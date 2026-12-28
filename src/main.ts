import "./style.css";
import {
  AMMORA_FEE_POLICY_VERSION,
  AmmoraV4LaunchCurveClient,
  ammoraLaunchFactoryV4Abi,
  buildCreateAmmoraV4Launch,
  classifyAmmoraV4ExactInputFill,
  getAmmoraV4ConfigAtBlock,
  getAmmoraV4NextConfigId,
  giwaSepoliaAutoRouteDeployment,
  parseAmmoraV4ConfigCreatedReceipt,
  parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4MigratedReceipt,
  parseAmmoraV4SwapReceipt,
  planCreateAmmoraV4Config,
  previewAmmoraLaunchFeeDistribution,
  verifyAmmoraV4CoreAtBlock,
} from "@ammora-protocol/sdk";
import {
  createPublicClient,
  createWalletClient,
  custom,
  encodeFunctionData,
  formatUnits,
  http,
  isAddress,
  parseAbi,
  parseUnits,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";

/* ------------------------------------------------------------------ */
/* Pinned deployment catalog (SDK 0.4.4) — never hard-code addresses.  */
/* ------------------------------------------------------------------ */
const deployment = giwaSepoliaAutoRouteDeployment;
if (deployment.chain.id !== 91342) throw new Error("GIWA Sepolia (91342) deployment required");
if (deployment.contracts.launch.protocolVersion !== 4) throw new Error("V4 launch deployment required");

const LAUNCH = deployment.contracts.launch;
const WETH = deployment.contracts.tokens.wrappedNative as Address;
const RPC_URL =
  (import.meta.env.VITE_GIWA_RPC_URL as string | undefined) || deployment.chain.rpcUrls[0];
const EXPLORER = deployment.chain.blockExplorerUrl ?? "https://sepolia-explorer.giwa.io";

const giwaSepolia = {
  id: 91342,
  name: "GIWA Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "GIWA Explorer", url: EXPLORER } },
  testnet: true,
} as const;

const publicClient: PublicClient = createPublicClient({
  chain: giwaSepolia,
  transport: http(RPC_URL),
});

/** Operator preferences supplied for this build. */
const PROJECT_NAME = "GIWA PUMP";
const PREFERRED_OWNER_FEE_PERCENT = 1.5;
const PREFERRED_OWNER_FEE_BPS = Math.round(PREFERRED_OWNER_FEE_PERCENT * 100); // 150 bps

/** Known non-graduating Config — blocked for new launches (Ammora graduation-safety guide). */
const BLOCKED_CONFIG = {
  registry: "0x6d043014972b87406C4757a5f2d655A24e0b0aF9",
  configId: 6n,
  configHash: "0x6048908774397e0691bb0e19f72dabb790eb0d892d6081d3622b39e7f738e667",
};

const erc20Abi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
const wethAbi = parseAbi([
  "function deposit() payable",
  "function withdraw(uint256)",
]);

type ConfigSnapshot = Awaited<ReturnType<typeof getAmmoraV4ConfigAtBlock>>;
type CurveState = Awaited<ReturnType<AmmoraV4LaunchCurveClient["getStateAtBlock"]>>;

interface Preset {
  cliffFeeBps: number;
  creatorShareBps: number;
  exampleConfigIds: bigint[];
  count: number;
}

interface PendingTx {
  title: string;
  summaryHtml: string;
  plan: unknown;
  execute: () => Promise<void>;
}

const state = {
  account: null as Address | null,
  walletChainId: null as number | null,
  ethBalance: null as bigint | null,
  block: null as bigint | null,
  coreVerified: false,
  config: null as ConfigSnapshot | null,
  presets: [] as Preset[],
  selectedPreset: null as Preset | null,
  curve: null as Address | null,
  curveState: null as CurveState | null,
  curveConfig: null as ConfigSnapshot | null,
  baseMeta: null as { name: string; symbol: string; decimals: number } | null,
  quoteMeta: null as { name: string; symbol: string; decimals: number } | null,
  pending: null as PendingTx | null,
  busy: false,
};

/* ---------------- helpers ---------------- */
const $ = <T extends HTMLElement = HTMLElement>(id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};
const $opt = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T | null;
const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a);
const bpsPct = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}% (${bps} bps)`;
const fmt = (raw: bigint, decimals: number, maxFrac = 8) => {
  const s = formatUnits(raw, decimals);
  const [i, f = ""] = s.split(".");
  const frac = f.slice(0, maxFrac).replace(/0+$/, "");
  return frac ? `${i}.${frac}` : i;
};
const json = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2);
const txLink = (hash: string) =>
  `<a href="${EXPLORER}/tx/${hash}" target="_blank" rel="noreferrer">${short(hash)}</a>`;
const addrLink = (a: string) =>
  `<a href="${EXPLORER}/address/${a}" target="_blank" rel="noreferrer" class="mono">${esc(a)}</a>`;

function log(html: string) {
  const el = $("log");
  const div = document.createElement("div");
  div.innerHTML = `<span class="hint">${new Date().toLocaleTimeString()}</span> ${html}`;
  el.prepend(div);
}
function notice(id: string, html: string, kind: "" | "err" | "good" = "") {
  $(id).innerHTML = html ? `<div class="notice ${kind}">${html}</div>` : "";
}
function errText(e: unknown): string {
  const anyE = e as { shortMessage?: string; message?: string };
  return anyE?.shortMessage || anyE?.message || String(e);
}
async function freshBlock(): Promise<bigint> {
  const b = await publicClient.getBlockNumber();
  state.block = b;
  $("blockInfo").textContent = `block ${b.toString()}`;
  return b;
}
async function verifyCore(block: bigint) {
  await verifyAmmoraV4CoreAtBlock(
    publicClient,
    {
      configRegistry: LAUNCH.configRegistry,
      launchFactory: LAUNCH.factory,
      graduationAdapter: LAUNCH.graduationAdapter,
      feePolicy: LAUNCH.feePolicy,
    },
    block,
  );
  state.coreVerified = true;
}

/* ---------------- wallet ---------------- */
type Eip1193 = {
  request: (a: { method: string; params?: unknown }) => Promise<unknown>;
  on?: (ev: string, cb: (...a: never[]) => void) => void;
};
const injected = (): Eip1193 | null =>
  (window as unknown as { ethereum?: Eip1193 }).ethereum ?? null;

function walletClient(): WalletClient {
  const eth = injected();
  if (!eth) throw new Error("No injected wallet found. Open this page in a wallet browser or install a wallet extension.");
  return createWalletClient({ chain: giwaSepolia, transport: custom(eth as never) });
}

async function refreshWallet() {
  const eth = injected();
  if (!eth) {
    $("walletInfo").innerHTML = `No injected wallet detected. <span class="hint">Install MetaMask/Rabby or open in your mobile wallet browser. WalletConnect needs an operator project ID (see README).</span>`;
    return;
  }
  try {
    const accounts = (await eth.request({ method: "eth_accounts" })) as string[];
    const chainHex = (await eth.request({ method: "eth_chainId" })) as string;
    state.account = accounts[0] && isAddress(accounts[0]) ? (accounts[0] as Address) : null;
    state.walletChainId = parseInt(chainHex, 16);
    state.ethBalance = state.account
      ? await publicClient.getBalance({ address: state.account })
      : null;
  } catch {
    state.account = null;
  }
  renderWallet();
}

function renderWallet() {
  const el = $("walletInfo");
  if (!state.account) {
    el.innerHTML = `<button id="connectBtn">Connect wallet</button>`;
    $("connectBtn").addEventListener("click", () => void connectWallet());
    return;
  }
  const wrong = state.walletChainId !== 91342;
  el.innerHTML = `
    <span class="badge ${wrong ? "bad" : "ok"}">${wrong ? `wrong network (${state.walletChainId})` : "GIWA Sepolia · 91342"}</span>
    <span class="mono">${esc(short(state.account))}</span>
    <span class="hint">${state.ethBalance !== null ? `${fmt(state.ethBalance, 18, 6)} test ETH` : ""}</span>
    ${wrong ? `<button id="switchBtn" class="warn">Switch to GIWA Sepolia</button>` : ""}`;
  $opt("switchBtn")?.addEventListener("click", () => void switchChain());
}

async function connectWallet() {
  const eth = injected();
  if (!eth) return refreshWallet();
  try {
    await eth.request({ method: "eth_requestAccounts" });
    await refreshWallet();
    if (state.walletChainId !== 91342) await switchChain();
    log(`Wallet connected: <span class="mono">${esc(state.account ?? "")}</span>`);
  } catch (e) {
    log(`<b>Wallet connection rejected/failed:</b> ${esc(errText(e))}`);
  }
}

async function switchChain() {
  const eth = injected();
  if (!eth) return;
  try {
    await eth.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: "0x164ce" }], // 91342
    });
  } catch (e) {
    const code = (e as { code?: number })?.code;
    if (code === 4902) {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [{
          chainId: "0x164ce",
          chainName: "GIWA Sepolia",
          nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
          rpcUrls: [RPC_URL],
          blockExplorerUrls: [EXPLORER],
        }],
      });
    } else throw e;
  }
  await refreshWallet();
}

function requireWallet(): Address {
  if (!state.account) throw new Error("Connect your wallet first.");
  if (state.walletChainId !== 91342) throw new Error("Switch your wallet to GIWA Sepolia (91342) first.");
  return state.account;
}

/* ---------------- preview modal (explicit confirmation gate) ---------------- */
function showPreview(tx: PendingTx) {
  state.pending = tx;
  $("modalTitle").textContent = tx.title;
  $("modalSummary").innerHTML = tx.summaryHtml;
  $("modalPlan").textContent = json(tx.plan);
  ($("modalConfirmCheck") as HTMLInputElement).checked = false;
  ($("modalSign") as HTMLButtonElement).disabled = true;
  ($("previewModal") as HTMLDialogElement).showModal();
}
async function confirmPending() {
  if (!state.pending || state.busy) return;
  const tx = state.pending;
  state.busy = true;
  ($("modalSign") as HTMLButtonElement).disabled = true;
  try {
    await tx.execute();
    ($("previewModal") as HTMLDialogElement).close();
    state.pending = null;
  } catch (e) {
    notice("modalNotice", `<b>Not sent / failed:</b> ${esc(errText(e))}<br/>Nothing was retried automatically. Re-quote and preview again before signing.`, "err");
    log(`<b>${esc(tx.title)} failed:</b> ${esc(errText(e))}`);
  } finally {
    state.busy = false;
  }
}

/** Simulate + estimate gas for an unsigned tx; returns display rows. Throws if simulation reverts. */
async function simulate(
  account: Address,
  tx: { to: Address; data: Hex; value?: bigint },
): Promise<{ gas: bigint }> {
  await publicClient.call({ account, to: tx.to, data: tx.data, value: tx.value ?? 0n });
  const gas = await publicClient.estimateGas({ account, to: tx.to, data: tx.data, value: tx.value ?? 0n });
  return { gas };
}

async function sendAndWait(tx: { to: Address; data: Hex; value?: bigint }) {
  const account = requireWallet();
  const hash = await walletClient().sendTransaction({
    account,
    chain: giwaSepolia,
    to: tx.to,
    data: tx.data,
    value: tx.value ?? 0n,
  });
  log(`Transaction sent: ${txLink(hash)} — waiting for receipt…`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Transaction reverted: ${hash}`);
  log(`Confirmed in block ${receipt.blockNumber.toString()}: ${txLink(hash)}`);
  await refreshWallet();
  return receipt;
}

/* ---------------- operator Config + fee presets ---------------- */
function partnerEffectiveBps(cliffFeeBps: number, creatorShareBps: number): number {
  // SDK fee split of a hypothetical 10,000-unit total fee.
  const split = previewAmmoraLaunchFeeDistribution(10_000n, creatorShareBps, false);
  return (cliffFeeBps * Number(split.partnerFee)) / 10_000;
}
function isBlockedConfig(snap: ConfigSnapshot): boolean {
  return (
    LAUNCH.configRegistry.toLowerCase() === BLOCKED_CONFIG.registry.toLowerCase() &&
    snap.configId === BLOCKED_CONFIG.configId &&
    snap.configHash.toLowerCase() === BLOCKED_CONFIG.configHash.toLowerCase()
  );
}

async function loadConfig(id: bigint, opts?: { keepPreset?: boolean }) {
  if (!opts?.keepPreset) state.selectedPreset = null;
  const block = await freshBlock();
  await verifyCore(block);
  const snap = await getAmmoraV4ConfigAtBlock(publicClient, LAUNCH.configRegistry, id, block);
  state.config = snap;
  ($("configId") as HTMLInputElement).value = id.toString();
  ($("operatorConfirm") as HTMLInputElement).checked = false;
  renderConfig();
  log(`Loaded Config #${id.toString()} at block ${block.toString()} (hash <span class="mono">${esc(short(snap.configHash))}</span>).`);
  return snap;
}

function renderConfig() {
  const snap = state.config;
  const el = $("configInfo");
  if (!snap) {
    el.innerHTML = `<p class="hint">No Config loaded yet. Enter a Config ID you own or have approved, or scan supported fee presets below.</p>`;
    return;
  }
  const c = snap.config;
  const partnerBps = partnerEffectiveBps(c.cliffFeeBps, c.creatorShareOfNonProtocolBps);
  const split = previewAmmoraLaunchFeeDistribution(10_000n, c.creatorShareOfNonProtocolBps, false);
  const prefTotal = c.cliffFeeBps === PREFERRED_OWNER_FEE_BPS;
  const prefPartner = Math.abs(partnerBps - PREFERRED_OWNER_FEE_BPS) < 0.01;
  const blocked = isBlockedConfig(snap);
  const mine = state.account && c.partnerRecipient.toLowerCase() === state.account.toLowerCase();
  el.innerHTML = `
    ${blocked ? `<div class="notice err"><b>Blocked Config.</b> Config #6 with this hash is known not to graduate (its curve can sell the full supply without reserving graduation base). Token creation is disabled for it. Choose or register another Config.</div>` : ""}
    ${!snap.enabled ? `<div class="notice err"><b>Config disabled</b> — it cannot be launched on.</div>` : ""}
    <dl class="kv">
      <dt>Config</dt><dd>#${snap.configId.toString()} · ${snap.enabled ? "enabled" : "disabled"} · hash <span class="mono">${esc(snap.configHash)}</span></dd>
      <dt>Config owner</dt><dd>${addrLink(snap.identity.owner)}</dd>
      <dt>Partner fee recipient</dt><dd>${addrLink(c.partnerRecipient)} ${mine ? `<span class="badge ok">your wallet</span>` : `<span class="badge bad">not your wallet — partner fees go there</span>`}</dd>
      <dt>Fee claimer</dt><dd>${addrLink(snap.identity.feeClaimer)}</dd>
      <dt>Quote token</dt><dd>${addrLink(c.quoteToken)} ${c.quoteToken.toLowerCase() === WETH.toLowerCase() ? "(WETH)" : ""}</dd>
      <dt>Total curve fee (cliff)</dt><dd><b>${bpsPct(c.cliffFeeBps)}</b> of trade input at launch${c.feeNumberOfPeriods > 0 ? `, scheduler mode ${c.feeSchedulerMode}, ${c.feeNumberOfPeriods} period(s)` : " (static)"}${c.dynamicFeeEnabled ? " + dynamic fee" : ""}${c.rateLimiterEnabled ? " + rate-limiter fee" : ""}</dd>
      <dt>Fee split of total fee</dt><dd>protocol ${(Number(split.protocolFeeGross) / 100).toFixed(0)}% · creator ${(Number(split.creatorFee) / 100).toFixed(2)}% · partner/owner ${(Number(split.partnerFee) / 100).toFixed(2)}% <span class="hint">(creator share of non-protocol: ${bpsPct(c.creatorShareOfNonProtocolBps)})</span></dd>
      <dt>Partner/owner effective fee</dt><dd><b>${(partnerBps / 100).toFixed(3)}%</b> of trade input at the cliff rate</dd>
      <dt>Preferred owner fee ${PREFERRED_OWNER_FEE_PERCENT}%</dt><dd>${prefTotal || prefPartner
        ? `<span class="badge ok">supported by this Config</span>`
        : `<span class="badge bad">not supported by this Config</span> <span class="hint">Neither its total curve fee (${bpsPct(c.cliffFeeBps)}) nor its partner-effective fee (${(partnerBps / 100).toFixed(3)}%) equals ${PREFERRED_OWNER_FEE_PERCENT}%. ${PROJECT_NAME} will not silently change it — pick a supported preset below, or register your own Config from a template with a preset fee.</span>`}</dd>
      <dt>Creation fee</dt><dd>${fmt(c.poolCreationFee, 18)} ETH (native, paid by Creator)</dd>
      <dt>Supply / decimals</dt><dd>${fmt(c.totalSupply, c.tokenDecimals, 2)} tokens · ${c.tokenDecimals} decimals</dd>
      <dt>Graduation target</dt><dd>${fmt(c.migrationQuoteThreshold, 18, 6)} quote token net reserve · migration mode ${c.migrationMode} · migration quote fee ${bpsPct(c.migrationQuoteFeeBps)} · post-migration fee ${bpsPct(c.postMigrationFeeBps)}</dd>
      <dt>Leftover receiver</dt><dd>${addrLink(c.leftoverReceiver)}</dd>
    </dl>`;
  ($("createPreviewBtn") as HTMLButtonElement).disabled = blocked || !snap.enabled;
}

async function scanPresets() {
  const btn = $("scanPresetsBtn") as HTMLButtonElement;
  btn.disabled = true;
  try {
    let block: bigint;
    try {
      block = await freshBlock();
      await verifyCore(block);
    } catch {
      await new Promise((r) => setTimeout(r, 1500)); // one retry for a flaky RPC
      block = await freshBlock();
      await verifyCore(block);
    }
    const next = await getAmmoraV4NextConfigId(publicClient, LAUNCH.configRegistry, block);
    // Bounded sample: first 12 + latest 12 Configs. Labelled as a sample, never exhaustive.
    const ids = new Set<bigint>();
    for (let i = 1n; i <= 12n && i < next; i++) ids.add(i);
    for (let i = next - 1n; i >= next - 12n && i >= 1n; i--) ids.add(i);
    const byKey = new Map<string, Preset>();
    let done = 0;
    for (const id of [...ids].sort((a, b) => (a < b ? -1 : 1))) {
      $("presetInfo").innerHTML = `<p class="hint">Scanning Configs… ${done}/${ids.size} (block ${block.toString()}, next ID ${next.toString()})</p>`;
      try {
        const snap = await getAmmoraV4ConfigAtBlock(publicClient, LAUNCH.configRegistry, id, block);
        if (snap.enabled && !isBlockedConfig(snap)) {
          const key = `${snap.config.cliffFeeBps}/${snap.config.creatorShareOfNonProtocolBps}`;
          const p = byKey.get(key) ?? {
            cliffFeeBps: snap.config.cliffFeeBps,
            creatorShareBps: snap.config.creatorShareOfNonProtocolBps,
            exampleConfigIds: [],
            count: 0,
          };
          p.count += 1;
          if (p.exampleConfigIds.length < 6) p.exampleConfigIds.push(id);
          byKey.set(key, p);
        }
      } catch { /* skip unreadable config in sample */ }
      done += 1;
    }
    state.presets = [...byKey.values()].sort((a, b) => a.cliffFeeBps - b.cliffFeeBps);
    renderPresets(block, next);
    log(`Fee preset scan complete: ${state.presets.length} distinct supported fee schedule(s) in the sampled enabled Configs.`);
  } catch (e) {
    notice("presetNotice", esc(errText(e)), "err");
  } finally {
    btn.disabled = false;
  }
}

function renderPresets(block: bigint, next: bigint) {
  const el = $("presetInfo");
  if (!state.presets.length) {
    el.innerHTML = `<p class="hint">No enabled Configs found in the sample.</p>`;
    return;
  }
  el.innerHTML = `
    <p class="hint">Supported fee presets actually read from enabled on-chain Configs (sample: first 12 + latest 12 of ${next.toString()} IDs at block ${block.toString()}; not exhaustive).
    Preferred ${PREFERRED_OWNER_FEE_PERCENT}% is ${state.presets.some((p) => p.cliffFeeBps === PREFERRED_OWNER_FEE_BPS) ? "among them" : "<b>not</b> among the sampled presets"}.
    Choosing a preset loads an example Config — check its recipients before creating anything, or register your own Config from that template with the preset fee and your wallet as recipient.</p>
    <div class="presets">${state.presets.map((p, i) => `
      <button class="preset" data-preset="${i}">
        <b>${bpsPct(p.cliffFeeBps)} total fee</b>
        <span>creator share ${bpsPct(p.creatorShareBps)} of non-protocol<br/>
        partner/owner effective ≈ ${(partnerEffectiveBps(p.cliffFeeBps, p.creatorShareBps) / 100).toFixed(3)}% of trade<br/>
        seen in ${p.count} sampled Config(s), e.g. #${p.exampleConfigIds.map(String).join(", #")}</span>
      </button>`).join("")}</div>`;
  el.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((b) =>
    b.addEventListener("click", () => void choosePreset(state.presets[Number(b.dataset.preset)])),
  );
}

async function choosePreset(p: Preset) {
  state.selectedPreset = p;
  notice("presetNotice",
    `Preset selected: <b>${bpsPct(p.cliffFeeBps)} total curve fee</b>, creator share ${bpsPct(p.creatorShareBps)}. ` +
    `Loading example Config #${p.exampleConfigIds[0].toString()} for review. To earn the partner fee yourself, register your own Config from this template (button below) so the recipient is your wallet.`,
    "good");
  await loadConfig(p.exampleConfigIds[0], { keepPreset: true });
}

/** Register operator's own Config: clone loaded template, preset fee, own recipients. Preview first. */
async function previewRegisterConfig() {
  try {
    const account = requireWallet();
    const template = state.config;
    if (!template) throw new Error("Load a template Config first (or choose a preset).");
    if (isBlockedConfig(template)) throw new Error("Blocked template Config — choose another template.");
    const preset = state.selectedPreset ?? {
      cliffFeeBps: template.config.cliffFeeBps,
      creatorShareBps: template.config.creatorShareOfNonProtocolBps,
      exampleConfigIds: [template.configId],
      count: 1,
    };
    const config = {
      ...template.config,
      cliffFeeBps: preset.cliffFeeBps,
      creatorShareOfNonProtocolBps: preset.creatorShareBps,
      partnerRecipient: account,
      leftoverReceiver: account,
      liquidityDistribution: { ...template.config.liquidityDistribution, partner: account },
    };
    const plan = await planCreateAmmoraV4Config(
      publicClient, LAUNCH.configRegistry, config, template.segments, account, account,
    );
    const { gas } = await simulate(account, plan.transaction);
    const threshold = fmt(config.migrationQuoteThreshold, 18, 6);
    showPreview({
      title: "Register your GIWA PUMP Config — preview",
      summaryHtml: `
        <p>Clone of template Config #${template.configId.toString()} with the <b>supported preset fee ${bpsPct(preset.cliffFeeBps)}</b>
        (creator share ${bpsPct(preset.creatorShareBps)}), partner/leftover/LP-partner recipients set to your wallet.</p>
        <dl class="kv">
          <dt>Expected new Config ID</dt><dd>#${plan.expectedConfigId.toString()} (simulated #${plan.simulatedConfigId.toString()})</dd>
          <dt>Simulated Config hash</dt><dd class="mono">${esc(plan.simulatedConfigHash)}</dd>
          <dt>Registry</dt><dd>${addrLink(LAUNCH.configRegistry)}</dd>
          <dt>Graduation target</dt><dd>${threshold} quote token net reserve ${config.migrationQuoteThreshold < parseUnits("6.5", 18) ? `<span class="badge bad">below the 6.5 WETH recommended profile — this is a small test target inherited from the template</span>` : ""}</dd>
          <dt>Supply / decimals</dt><dd>${fmt(config.totalSupply, config.tokenDecimals, 2)} · ${config.tokenDecimals}</dd>
          <dt>Value / gas estimate</dt><dd>${fmt(plan.transaction.value ?? 0n, 18)} ETH · ~${gas.toString()} gas</dd>
        </dl>
        <div class="notice">A Config is immutable once registered. Supply, curve segments, graduation target and LP terms are inherited from the template — review them in the plan below. Registration alone creates no token and moves no funds beyond gas.</div>`,
      plan: { templateConfigId: template.configId.toString(), preset, config, segments: template.segments, transaction: plan.transaction, gasEstimate: gas.toString() },
      execute: async () => {
        const receipt = await sendAndWait(plan.transaction);
        const created = parseAmmoraV4ConfigCreatedReceipt(receipt, LAUNCH.configRegistry);
        log(`<b>Config registered:</b> #${created.configId.toString()} hash <span class="mono">${esc(created.configHash)}</span>`);
        state.selectedPreset = preset;
        await loadConfig(created.configId, { keepPreset: true });
      },
    });
  } catch (e) {
    notice("presetNotice", esc(errText(e)), "err");
  }
}

/* ---------------- token creation ---------------- */
async function previewCreateToken() {
  try {
    const account = requireWallet();
    const snap = state.config;
    if (!snap) throw new Error("Load and approve a Config first.");
    if (isBlockedConfig(snap) || !snap.enabled) throw new Error("This Config cannot be launched on.");
    if (!($("operatorConfirm") as HTMLInputElement).checked)
      throw new Error("Tick the operator confirmation for this exact Config (fees + recipients) first.");
    const name = ($("tokenName") as HTMLInputElement).value.trim();
    const symbol = ($("tokenSymbol") as HTMLInputElement).value.trim();
    const metadataURI = ($("tokenMeta") as HTMLInputElement).value.trim();
    if (!name || !symbol || !metadataURI) throw new Error("Name, symbol and metadata URI are required.");
    const tx = buildCreateAmmoraV4Launch(
      { name, symbol, metadataURI, creatorMetadataURI: metadataURI, tokenDecimals: snap.config.tokenDecimals },
      snap.configId,
      snap.config.poolCreationFee,
    );
    const fullTx = { to: LAUNCH.factory, data: tx.data, value: tx.value };
    const { gas } = await simulate(account, fullTx);
    const mine = snap.config.partnerRecipient.toLowerCase() === account.toLowerCase();
    showPreview({
      title: `Create token ${symbol} — preview`,
      summaryHtml: `
        <dl class="kv">
          <dt>Token</dt><dd>${esc(name)} (${esc(symbol)}), ${snap.config.tokenDecimals} decimals</dd>
          <dt>Metadata URI</dt><dd class="mono">${esc(metadataURI)}</dd>
          <dt>Config</dt><dd>#${snap.configId.toString()} · hash <span class="mono">${esc(short(snap.configHash))}</span></dd>
          <dt>Curve fee</dt><dd>${bpsPct(snap.config.cliffFeeBps)} total · partner/owner effective ≈ ${(partnerEffectiveBps(snap.config.cliffFeeBps, snap.config.creatorShareOfNonProtocolBps) / 100).toFixed(3)}%</dd>
          <dt>Partner recipient</dt><dd>${addrLink(snap.config.partnerRecipient)} ${mine ? "" : `<span class="badge bad">not your wallet</span>`}</dd>
          <dt>Factory</dt><dd>${addrLink(LAUNCH.factory)}</dd>
          <dt>Creation fee (value)</dt><dd>${fmt(tx.value, 18)} ETH + gas (~${gas.toString()})</dd>
          <dt>Creator</dt><dd>${addrLink(account)}</dd>
        </dl>
        <div class="notice">Simulation passed. Nothing is sent until you confirm below and sign in your wallet. The token/curve addresses are taken from the confirmed receipt, never predicted.</div>`,
      plan: { configId: snap.configId.toString(), configHash: snap.configHash, name, symbol, metadataURI, transaction: fullTx, gasEstimate: gas.toString() },
      execute: async () => {
        const receipt = await sendAndWait(fullTx);
        const created = parseAmmoraV4LaunchCreatedReceipt(receipt, LAUNCH.factory);
        if (created.configId !== snap.configId || created.configHash.toLowerCase() !== snap.configHash.toLowerCase())
          throw new Error("Launch receipt does not match the approved Config.");
        log(`<b>Token created:</b> ${addrLink(created.token)} · curve ${addrLink(created.curve)}`);
        ($("curveAddr") as HTMLInputElement).value = created.curve;
        await loadCurve(created.curve);
      },
    });
  } catch (e) {
    notice("createNotice", esc(errText(e)), "err");
  }
}

/* ---------------- market: curve state, quote, trade, graduation ---------------- */
function curveClient(curve: Address) {
  return new AmmoraV4LaunchCurveClient(publicClient, curve, {
    launchFactory: LAUNCH.factory,
    feePolicy: LAUNCH.feePolicy,
  });
}

async function tokenMeta(token: Address) {
  const [name, symbol, decimals] = await Promise.all([
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: "name" }).catch(() => "?"),
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "?"),
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
  ]);
  return { name: String(name), symbol: String(symbol), decimals: Number(decimals) };
}

async function loadCurve(curve: Address) {
  const block = await freshBlock();
  await verifyCore(block);
  const sdk = curveClient(curve);
  const st = await sdk.getStateAtBlock(block);
  // Bind curve to reviewed factory + fee policy at the same block.
  const factoryToken = await publicClient.readContract({
    address: LAUNCH.factory, abi: ammoraLaunchFactoryV4Abi, functionName: "tokenForCurve",
    args: [curve], blockNumber: block,
  });
  if (
    factoryToken === zeroAddress ||
    factoryToken.toLowerCase() !== st.baseToken.toLowerCase() ||
    st.feePolicy.toLowerCase() !== LAUNCH.feePolicy.toLowerCase() ||
    st.feePolicyVersion.toLowerCase() !== AMMORA_FEE_POLICY_VERSION.toLowerCase()
  ) throw new Error("Curve is not bound to the reviewed V4 factory and fee policy.");
  state.curve = curve;
  state.curveState = st;
  state.baseMeta = await tokenMeta(st.baseToken);
  state.quoteMeta = await tokenMeta(st.quoteToken);
  state.curveConfig = await getAmmoraV4ConfigAtBlock(publicClient, LAUNCH.configRegistry, st.configId, block).catch(() => null);
  renderCurve();
  log(`Loaded curve ${addrLink(curve)} — ${esc(state.baseMeta.symbol)}/${esc(state.quoteMeta.symbol)}, status ${st.status}, Config #${st.configId.toString()}.`);
}

const STATUS = ["Not started", "Active (bonding curve)", "Ready to migrate", "Migrated (graduated)"];

function renderCurve() {
  const st = state.curveState;
  const el = $("curveInfo");
  if (!st || !state.curve) {
    el.innerHTML = `<p class="hint">Paste a curve address or pick a recent launch below.</p>`;
    $("gradInfo").innerHTML = "";
    return;
  }
  const b = state.baseMeta!, q = state.quoteMeta!;
  const progressBps = st.migrationQuoteThreshold > 0n
    ? Number((st.quoteReserve * 10_000n) / st.migrationQuoteThreshold)
    : 0;
  el.innerHTML = `
    <dl class="kv">
      <dt>Market</dt><dd><b>${esc(b.name)} (${esc(b.symbol)})</b> / ${esc(q.symbol)} · Config #${st.configId.toString()}</dd>
      <dt>Curve</dt><dd>${addrLink(state.curve)}</dd>
      <dt>Token</dt><dd>${addrLink(st.baseToken)}</dd>
      <dt>Creator</dt><dd>${addrLink(st.creator)}</dd>
      <dt>Status</dt><dd><span class="badge ${st.status === 1 ? "ok" : st.status === 3 ? "ok" : ""}">${STATUS[st.status] ?? st.status}</span></dd>
      <dt>Current curve fee</dt><dd>${bpsPct(st.currentFeeBps)}${st.currentDynamicFeeBps ? ` + dynamic ${bpsPct(st.currentDynamicFeeBps)}` : ""}</dd>
      <dt>Reserves</dt><dd>${fmt(st.baseReserve, b.decimals, 2)} ${esc(b.symbol)} · ${fmt(st.quoteReserve, q.decimals, 6)} ${esc(q.symbol)}</dd>
      <dt>Partner recipient</dt><dd>${addrLink(st.partnerRecipient)}</dd>
      <dt>Fee vault</dt><dd>${addrLink(st.feeVault)}</dd>
    </dl>`;
  $("gradInfo").innerHTML = `
    <h3>Graduation</h3>
    <div class="hint">${fmt(st.quoteReserve, q.decimals, 6)} / ${fmt(st.migrationQuoteThreshold, q.decimals, 6)} ${esc(q.symbol)} net quote reserve
      (${(progressBps / 100).toFixed(2)}%) · base threshold ${fmt(st.migrationBaseThreshold, b.decimals, 2)} ${esc(b.symbol)}</div>
    <div class="bar"><div style="width:${Math.min(100, progressBps / 100)}%"></div></div>
    ${st.status === 2 ? `<div class="notice good"><b>Ready to migrate.</b> The final buy is done; migration is a separate permissionless transaction. Preview it below — nothing is sent without your confirmation.</div>
      <p><button id="migratePreviewBtn" class="warn">Preview migration</button></p>` : ""}
    ${st.status === 3 ? `<div class="notice good"><b>Graduated.</b> Canonical pool: ${addrLink(st.canonicalPool)}. Trade there with the concentrated-pool flow; curve trading is closed.</div>` : ""}
    ${st.status === 1 ? `<p class="hint">Reaching the target makes the curve <b>Ready to migrate</b> — it does not graduate automatically. A separate migration transaction creates the pool.</p>` : ""}`;
  $opt("migratePreviewBtn")?.addEventListener("click", () => void previewMigrate());
}

async function recentLaunches() {
  const el = $("recentInfo");
  el.innerHTML = `<p class="hint">Reading recent LaunchCreated events…</p>`;
  try {
    const head = await freshBlock();
    const from = head > 5000n ? head - 5000n : 0n;
    const logs = await publicClient.getLogs({
      address: LAUNCH.factory,
      event: ammoraLaunchFactoryV4Abi.find((x) => x.type === "event" && x.name === "LaunchCreated") as never,
      fromBlock: from,
      toBlock: head,
    });
    const rows = logs.slice(-12).reverse();
    if (!rows.length) { el.innerHTML = `<p class="hint">No launches in the last 5,000 blocks.</p>`; return; }
    el.innerHTML = `<table><thead><tr><th>Token</th><th>Config</th><th>Curve</th><th></th></tr></thead><tbody>
      ${rows.map((l) => {
        const a = (l as unknown as { args: { token: Address; curve: Address; configId: bigint; metadataURI: string } }).args;
        let label = short(a.token);
        try {
          if (a.metadataURI.startsWith("data:application/json,")) {
            const m = JSON.parse(decodeURIComponent(a.metadataURI.slice("data:application/json,".length)));
            if (m.symbol) label = `${m.symbol} · ${short(a.token)}`;
          }
        } catch { /* keep address label */ }
        return `<tr><td>${esc(label)}</td><td>#${a.configId.toString()}</td><td class="mono">${esc(short(a.curve))}</td>
          <td><button class="secondary" data-curve="${a.curve}">Open</button></td></tr>`;
      }).join("")}</tbody></table>
      <p class="hint">Last 5,000 blocks up to ${head.toString()}. Opening a market only reads chain state.</p>`;
    el.querySelectorAll<HTMLButtonElement>("[data-curve]").forEach((btn) =>
      btn.addEventListener("click", () => {
        ($("curveAddr") as HTMLInputElement).value = btn.dataset.curve!;
        void loadCurve(btn.dataset.curve as Address).catch((e) => notice("tradeNotice", esc(errText(e)), "err"));
      }),
    );
  } catch (e) {
    el.innerHTML = "";
    notice("tradeNotice", esc(errText(e)), "err");
  }
}

let tradeSide: "buy" | "sell" = "buy";

async function previewTrade() {
  try {
    const account = requireWallet();
    if (!state.curve || !state.curveState) throw new Error("Load a curve market first.");
    const st = state.curveState;
    if (st.status !== 1) throw new Error(`Curve is not active (status ${st.status}: ${STATUS[st.status] ?? "?"}).`);
    const b = state.baseMeta!, q = state.quoteMeta!;
    const amountStr = ($("tradeAmount") as HTMLInputElement).value.trim();
    const slippageBps = Number(($("slippageBps") as HTMLInputElement).value || "100");
    if (!Number.isSafeInteger(slippageBps) || slippageBps < 0 || slippageBps > 1000)
      throw new Error("Slippage must be 0–1000 bps.");
    const baseForQuote = tradeSide === "sell";
    const inMeta = baseForQuote ? b : q;
    const outMeta = baseForQuote ? q : b;
    const amountIn = parseUnits(amountStr, inMeta.decimals);
    if (amountIn <= 0n) throw new Error("Amount must be positive.");

    const block = await freshBlock();
    const sdk = curveClient(state.curve);
    const freshState = await sdk.getStateAtBlock(block);
    if (freshState.status !== 1) throw new Error("Curve stopped being active — reload the market.");
    const quote = await sdk.quoteExactInputAtBlock(amountIn, baseForQuote, block);
    const fill = classifyAmmoraV4ExactInputFill(quote, baseForQuote);
    if (fill.kind === "terminal-dust" || quote.amountOut === 0n)
      throw new Error("Terminal-dust quote: zero output at the curve end. Stop — do not approve. Ask the operator to review a different amount.");
    if (fill.kind === "partial")
      throw new Error("Partial fill quote. Ordinary orders must fill in full; reduce the amount and re-quote.");
    const minimumOut = (quote.amountOut * BigInt(10_000 - slippageBps)) / 10_000n || 1n;

    const tokenIn = baseForQuote ? st.baseToken : st.quoteToken;
    const [balance, allowance] = await Promise.all([
      publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
      publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: "allowance", args: [account, state.curve] }),
    ]);
    const needsApproval = allowance < amountIn;
    const creatorShare = state.curveConfig?.config.creatorShareOfNonProtocolBps;
    const split = creatorShare !== undefined
      ? previewAmmoraLaunchFeeDistribution(quote.fee, creatorShare, false)
      : null;

    const plan = await sdk.planSwapExactInput({
      includedAmountIn: amountIn,
      baseForQuote,
      allowPartialFill: fill.allowPartialFill,
      slippageBps,
      recipient: account,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 20 * 60),
    });
    // Simulation: swap call may revert pre-approval; simulate only when allowance covers it.
    let simNote = "Swap simulation deferred until the exact approval is confirmed; the plan is re-quoted and re-simulated before signing.";
    let gas: bigint | null = null;
    if (!needsApproval) {
      const sim = await simulate(account, plan.transaction);
      gas = sim.gas;
      simNote = `Simulation passed at preview time. Gas estimate ~${gas.toString()}.`;
    }

    const curve = state.curve;
    showPreview({
      title: `${tradeSide === "buy" ? "Buy" : "Sell"} ${b.symbol} — preview`,
      summaryHtml: `
        <dl class="kv">
          <dt>Market</dt><dd>${esc(b.symbol)}/${esc(q.symbol)} · curve ${addrLink(curve)} · block ${block.toString()}</dd>
          <dt>You pay</dt><dd><b>${fmt(amountIn, inMeta.decimals, 8)} ${esc(inMeta.symbol)}</b> (balance ${fmt(balance, inMeta.decimals, 8)})</dd>
          <dt>Expected out</dt><dd><b>${fmt(quote.amountOut, outMeta.decimals, 8)} ${esc(outMeta.symbol)}</b></dd>
          <dt>Minimum out</dt><dd>${fmt(minimumOut, outMeta.decimals, 8)} ${esc(outMeta.symbol)} (slippage ${slippageBps} bps)</dd>
          <dt>Curve fee</dt><dd>${fmt(quote.fee, inMeta.decimals, 8)} ${esc(inMeta.symbol)} at ${bpsPct(freshState.currentFeeBps)}${split ? `<br/><span class="hint">split ≈ protocol ${fmt(split.protocolFeeGross, inMeta.decimals, 8)} · creator ${fmt(split.creatorFee, inMeta.decimals, 8)} · partner/owner ${fmt(split.partnerFee, inMeta.decimals, 8)} ${esc(inMeta.symbol)}</span>` : ""}</dd>
          <dt>Fill</dt><dd>${fill.kind}${fill.kind === "graduation-boundary" ? ` — consumes ${fmt(fill.consumedAmountIn, inMeta.decimals, 8)}, unused ${fmt(fill.refundableAmountIn, inMeta.decimals, 8)} ${esc(inMeta.symbol)} stays in your wallet; migration is a separate transaction afterwards` : ""}</dd>
          <dt>Approval</dt><dd>${needsApproval ? `Exact approval of ${fmt(amountIn, inMeta.decimals, 8)} ${esc(inMeta.symbol)} to the curve first (never unlimited), then re-quote before the swap signature.` : "Existing allowance covers this trade; no approval needed."}</dd>
          <dt>Recipient</dt><dd>${addrLink(account)}</dd>
        </dl>
        <div class="notice">${esc(simNote)} Quote is a snapshot — if the re-plan after approval is worse than this minimum, signing stops and you get a fresh preview.</div>`,
      plan: {
        curve, side: tradeSide, amountIn: amountIn.toString(), quote, fill,
        minimumOut: minimumOut.toString(), slippageBps,
        approval: needsApproval ? { token: tokenIn, spender: curve, amount: amountIn.toString() } : null,
        transaction: plan.transaction, gasEstimate: gas?.toString() ?? null,
      },
      execute: async () => {
        if (needsApproval) {
          const approveTx = {
            to: tokenIn,
            data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [curve, amountIn] }),
          };
          await simulate(account, approveTx);
          await sendAndWait(approveTx);
        }
        // Re-plan at execution time; never sign a worse minimum than previewed.
        const sdk2 = curveClient(curve);
        const replan = await sdk2.planSwapExactInput({
          includedAmountIn: amountIn,
          baseForQuote,
          allowPartialFill: fill.allowPartialFill,
          slippageBps,
          recipient: account,
          deadline: BigInt(Math.floor(Date.now() / 1000) + 20 * 60),
        });
        if (replan.quote.minimumAmountOut < minimumOut)
          throw new Error(`Quote moved: new minimum ${replan.quote.minimumAmountOut.toString()} < previewed ${minimumOut.toString()}. Nothing signed — preview again.`);
        await simulate(account, replan.transaction);
        const receipt = await sendAndWait(replan.transaction);
        const swap = parseAmmoraV4SwapReceipt(receipt, curve, {
          trader: account, recipient: account, baseForQuote,
          requestedAmountIn: amountIn, minimumAmountOut: minimumOut,
        });
        log(`<b>Swap confirmed:</b> paid ${fmt(swap.consumedAmountIn, inMeta.decimals, 8)} ${esc(inMeta.symbol)}, received ${fmt(swap.amountOut, outMeta.decimals, 8)} ${esc(outMeta.symbol)}, fee ${fmt(swap.fee, inMeta.decimals, 8)} ${esc(inMeta.symbol)}${swap.amountLeft > 0n ? `, unused ${fmt(swap.amountLeft, inMeta.decimals, 8)} returned` : ""}.`);
        await loadCurve(curve);
      },
    });
  } catch (e) {
    notice("tradeNotice", esc(errText(e)), "err");
  }
}

async function previewMigrate() {
  try {
    const account = requireWallet();
    if (!state.curve) throw new Error("Load a curve first.");
    const block = await freshBlock();
    const sdk = curveClient(state.curve);
    const progress = await sdk.getMigrationProgressAtBlock(block);
    if (progress.migrated) throw new Error(`Already migrated to ${progress.canonicalPool}.`);
    if (!progress.ready) throw new Error("Curve is not ReadyToMigrate yet.");
    const plan = await sdk.planMigrateAtBlock(block);
    const { gas } = await simulate(account, plan.transaction);
    const curve = state.curve;
    showPreview({
      title: "Graduate (migrate to pool) — preview",
      summaryHtml: `
        <dl class="kv">
          <dt>Curve</dt><dd>${addrLink(curve)}</dd>
          <dt>Reserve / target</dt><dd>${fmt(progress.current, 18, 6)} / ${fmt(progress.target, 18, 6)} quote token</dd>
          <dt>Migration target</dt><dd>${addrLink(plan.transaction.to)}</dd>
          <dt>Value / gas estimate</dt><dd>${fmt(plan.transaction.value ?? 0n, 18)} ETH · ~${gas.toString()} gas</dd>
        </dl>
        <div class="notice">Migration is permissionless and separate from the final buy. Simulation passed. The canonical pool is read from the confirmed receipt.</div>`,
      plan: { curve, progress, transaction: plan.transaction, gasEstimate: gas.toString() },
      execute: async () => {
        const receipt = await sendAndWait(plan.transaction);
        const migrated = parseAmmoraV4MigratedReceipt(receipt, curve);
        log(`<b>Graduated:</b> canonical pool ${addrLink(migrated.canonicalPool)} (base ${migrated.baseAmount.toString()}, quote ${migrated.quoteAmount.toString()}).`);
        await loadCurve(curve);
      },
    });
  } catch (e) {
    notice("tradeNotice", esc(errText(e)), "err");
  }
}

async function previewWrap(unwrap: boolean) {
  try {
    const account = requireWallet();
    const amountStr = ($("wrapAmount") as HTMLInputElement).value.trim();
    const amount = parseUnits(amountStr, 18);
    if (amount <= 0n) throw new Error("Amount must be positive.");
    const tx = unwrap
      ? { to: WETH, data: encodeFunctionData({ abi: wethAbi, functionName: "withdraw", args: [amount] }), value: 0n }
      : { to: WETH, data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }), value: amount };
    const { gas } = await simulate(account, tx);
    showPreview({
      title: `${unwrap ? "Unwrap WETH → ETH" : "Wrap ETH → WETH"} — preview`,
      summaryHtml: `<dl class="kv"><dt>Amount</dt><dd>${fmt(amount, 18, 8)} ${unwrap ? "WETH → ETH" : "ETH → WETH"}</dd>
        <dt>WETH contract</dt><dd>${addrLink(WETH)}</dd><dt>Gas estimate</dt><dd>~${gas.toString()}</dd></dl>
        <p class="hint">Curve buys pay in WETH (the quote token); native ETH only pays gas and the creation fee.</p>`,
      plan: { transaction: tx, gasEstimate: gas.toString() },
      execute: async () => { await sendAndWait(tx); },
    });
  } catch (e) {
    notice("tradeNotice", esc(errText(e)), "err");
  }
}

/* ---------------- page ---------------- */
function render() {
  $("app").innerHTML = `
  <div class="wrap">
    <header class="top">
      <div class="brand">
        <div class="logo">G</div>
        <div>
          <h1>${PROJECT_NAME}</h1>
          <div class="sub">Token launchpad · Ammora SDK 0.4.4 · <span class="badge">GIWA Sepolia testnet · 91342</span> <span class="hint" id="blockInfo"></span></div>
        </div>
      </div>
      <div class="row" id="walletInfo"></div>
    </header>

    <div class="notice" style="margin-bottom:16px">
      <b>Testnet only.</b> Every transaction stays in <b>preview</b> — with quote, fees and the full transaction plan — until you explicitly confirm and sign in your wallet.
      Preferred owner fee is <b>${PREFERRED_OWNER_FEE_PERCENT}%</b>; it is only used if the approved on-chain Config actually supports it. Otherwise you choose a supported preset below. Nothing is silently repriced.
    </div>

    <section class="card">
      <h2>Deployment (pinned SDK catalog)</h2>
      <dl class="kv">
        <dt>Chain</dt><dd>GIWA Sepolia · 91342 · RPC <span class="mono">${esc(RPC_URL)}</span></dd>
        <dt>Config registry</dt><dd>${addrLink(LAUNCH.configRegistry)}</dd>
        <dt>Launch factory</dt><dd>${addrLink(LAUNCH.factory)}</dd>
        <dt>Fee policy</dt><dd>${addrLink(LAUNCH.feePolicy)}</dd>
        <dt>Graduation adapter</dt><dd>${addrLink(LAUNCH.graduationAdapter)}</dd>
        <dt>WETH (quote)</dt><dd>${addrLink(WETH)}</dd>
        <dt>Core verification</dt><dd id="coreInfo">checking…</dd>
      </dl>
    </section>

    <div class="grid">
      <div>
        <section class="card">
          <h2>1 · Operator Config &amp; fees</h2>
          <p class="hint">A Config is the immutable launch policy: curve, fees, recipients, graduation. Load one you own/approved, or scan the supported fee presets that exist on-chain.</p>
          <div class="row">
            <div class="field"><label for="configId">Config ID</label><input id="configId" inputmode="numeric" placeholder="e.g. 67" /></div>
            <button id="loadConfigBtn">Load Config</button>
            <button id="scanPresetsBtn" class="secondary">Scan supported fee presets</button>
          </div>
          <div id="presetNotice"></div>
          <div id="presetInfo"></div>
          <div id="configInfo"></div>
          <label class="check"><input type="checkbox" id="operatorConfirm" />
            <span>I approve this exact Config for ${PROJECT_NAME} launches — including its fee schedule and the partner recipient shown above.</span></label>
          <p><button id="registerConfigBtn" class="secondary">Preview registering my own Config from this template (preset fee, my wallet as recipient)</button></p>
        </section>

        <section class="card">
          <h2>2 · Create token</h2>
          <div class="row">
            <div class="field"><label for="tokenName">Name</label><input id="tokenName" placeholder="My Token" /></div>
            <div class="field"><label for="tokenSymbol">Symbol</label><input id="tokenSymbol" placeholder="MTK" /></div>
          </div>
          <div class="field" style="margin-top:10px"><label for="tokenMeta">Metadata URI (public https/ipfs/data JSON)</label>
            <input id="tokenMeta" placeholder="https://…/metadata.json" /></div>
          <p class="hint">Decimals, supply, curve and fees come from the approved Config — they are not editable here. Creation pays the Config creation fee + gas in test ETH.</p>
          <button id="createPreviewBtn">Preview token creation</button>
          <div id="createNotice"></div>
        </section>
      </div>

      <div>
        <section class="card">
          <h2>3 · Market — bonding curve</h2>
          <div class="row">
            <div class="field"><label for="curveAddr">Curve address</label><input id="curveAddr" class="mono" placeholder="0x…" /></div>
            <button id="loadCurveBtn">Load market</button>
            <button id="recentBtn" class="secondary">Recent launches</button>
          </div>
          <div id="recentInfo"></div>
          <div id="curveInfo"></div>
          <div id="gradInfo"></div>

          <h3>Trade</h3>
          <div class="row">
            <button id="buyToggle" class="toggle" aria-pressed="true">Buy</button>
            <button id="sellToggle" class="toggle" aria-pressed="false">Sell</button>
            <div class="field"><label for="tradeAmount" id="tradeAmountLabel">Amount in (WETH)</label>
              <input id="tradeAmount" inputmode="decimal" placeholder="0.001" /></div>
            <div class="field" style="flex:0 1 130px"><label for="slippageBps">Slippage (bps)</label>
              <input id="slippageBps" inputmode="numeric" value="100" /></div>
          </div>
          <p><button id="tradePreviewBtn">Quote &amp; preview trade</button></p>
          <div id="tradeNotice"></div>

          <h3>Wrap / unwrap</h3>
          <div class="row">
            <div class="field"><label for="wrapAmount">Amount (ETH/WETH)</label><input id="wrapAmount" inputmode="decimal" placeholder="0.01" /></div>
            <button id="wrapBtn" class="secondary">Preview wrap</button>
            <button id="unwrapBtn" class="secondary">Preview unwrap</button>
          </div>
          <p class="hint">Need test ETH? Use the official GIWA faucet, then wrap a little ETH to WETH for curve buys. Keep some native ETH for gas.</p>
        </section>

        <section class="card">
          <h2>Activity</h2>
          <div class="log" id="log"></div>
        </section>
      </div>
    </div>

    <footer>
      Built with <span class="mono">@ammora-protocol/sdk@0.4.4</span> (exact) + viem, deployment <span class="mono">${esc(deployment.slot)}</span>.
      Docs: <a href="https://docs.ammora.org/guides/launchpad" target="_blank" rel="noreferrer">Ammora launchpad guide</a>.
      Testnet assets have no real value. Verify every preview in your wallet before signing; never share a seed phrase or private key with this page.
    </footer>
  </div>

  <dialog id="previewModal">
    <div class="modal-body">
      <h2 id="modalTitle">Preview</h2>
      <div id="modalSummary"></div>
      <h3>Transaction plan</h3>
      <pre class="plan" id="modalPlan"></pre>
      <div id="modalNotice"></div>
      <label class="check"><input type="checkbox" id="modalConfirmCheck" />
        <span>I reviewed the quote, fees, recipients and plan above and explicitly confirm sending this transaction on GIWA Sepolia (91342).</span></label>
      <div class="row" style="margin-top:16px">
        <button id="modalSign" disabled>Confirm &amp; sign in wallet</button>
        <button id="modalCancel" class="secondary">Cancel — send nothing</button>
      </div>
    </div>
  </dialog>`;
}

function wire() {
  $("loadConfigBtn").addEventListener("click", () => {
    const v = ($("configId") as HTMLInputElement).value.trim();
    if (!/^\d+$/.test(v)) return notice("presetNotice", "Config ID must be a positive integer.", "err");
    void loadConfig(BigInt(v)).catch((e) => notice("presetNotice", esc(errText(e)), "err"));
  });
  $("scanPresetsBtn").addEventListener("click", () => void scanPresets());
  $("registerConfigBtn").addEventListener("click", () => void previewRegisterConfig());
  $("createPreviewBtn").addEventListener("click", () => void previewCreateToken());
  $("loadCurveBtn").addEventListener("click", () => {
    const v = ($("curveAddr") as HTMLInputElement).value.trim();
    if (!isAddress(v)) return notice("tradeNotice", "Enter a valid curve address.", "err");
    void loadCurve(v).catch((e) => notice("tradeNotice", esc(errText(e)), "err"));
  });
  $("recentBtn").addEventListener("click", () => void recentLaunches());
  const setSide = (side: "buy" | "sell") => {
    tradeSide = side;
    ($("buyToggle") as HTMLButtonElement).setAttribute("aria-pressed", String(side === "buy"));
    ($("sellToggle") as HTMLButtonElement).setAttribute("aria-pressed", String(side === "sell"));
    $("tradeAmountLabel").textContent = side === "buy"
      ? `Amount in (${state.quoteMeta?.symbol ?? "WETH"})`
      : `Amount in (${state.baseMeta?.symbol ?? "token"})`;
  };
  $("buyToggle").addEventListener("click", () => setSide("buy"));
  $("sellToggle").addEventListener("click", () => setSide("sell"));
  $("tradePreviewBtn").addEventListener("click", () => void previewTrade());
  $("wrapBtn").addEventListener("click", () => void previewWrap(false));
  $("unwrapBtn").addEventListener("click", () => void previewWrap(true));
  ($("modalConfirmCheck") as HTMLInputElement).addEventListener("change", (e) => {
    ($("modalSign") as HTMLButtonElement).disabled = !(e.target as HTMLInputElement).checked;
  });
  $("modalSign").addEventListener("click", () => void confirmPending());
  $("modalCancel").addEventListener("click", () => {
    state.pending = null;
    ($("previewModal") as HTMLDialogElement).close();
    log("Preview cancelled — nothing sent.");
  });
  const eth = injected();
  eth?.on?.("accountsChanged", () => void refreshWallet());
  eth?.on?.("chainChanged", () => void refreshWallet());
}

async function init() {
  render();
  wire();
  renderConfig();
  renderCurve();
  await refreshWallet();
  try {
    let block: bigint;
    try {
      block = await freshBlock();
      await verifyCore(block);
    } catch {
      await new Promise((r) => setTimeout(r, 1500)); // one retry for a flaky RPC
      block = await freshBlock();
      await verifyCore(block);
    }
    $("coreInfo").innerHTML = `<span class="badge ok">verified at block ${block.toString()}</span> <span class="hint">registry/factory/adapter/fee-policy bindings match the pinned catalog</span>`;
    log(`Connected to GIWA Sepolia RPC. Core deployment verified at block ${block.toString()}.`);
  } catch (e) {
    $("coreInfo").innerHTML = `<span class="badge bad">verification failed</span> ${esc(errText(e))}`;
  }
  const defaultConfig = import.meta.env.VITE_DEFAULT_CONFIG_ID as string | undefined;
  const defaultCurve = import.meta.env.VITE_DEFAULT_CURVE as string | undefined;
  if (defaultConfig && /^\d+$/.test(defaultConfig))
    await loadConfig(BigInt(defaultConfig)).catch((e) => log(`Default Config load failed: ${esc(errText(e))}`));
  if (defaultCurve && isAddress(defaultCurve)) {
    ($("curveAddr") as HTMLInputElement).value = defaultCurve;
    await loadCurve(defaultCurve).catch((e) => log(`Default curve load failed: ${esc(errText(e))}`));
  }
}

void init();
