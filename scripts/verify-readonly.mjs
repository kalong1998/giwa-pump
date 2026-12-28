/**
 * Read-only verification for GIWA PUMP. Sends NOTHING.
 * - pinned SDK deployment catalog (GIWA Sepolia 91342, V4)
 * - core contract bindings at a fresh block
 * - a few on-chain Configs + their actual fee schedules
 * - a live bonding-curve quote + unsigned swap plan on a recent launch
 * - an unsigned token-creation plan (simulated with eth_call only)
 */
import { createPublicClient, formatUnits, http } from "viem";
import * as sdk from "@ammora-protocol/sdk";

const d = sdk.giwaSepoliaAutoRouteDeployment;
const L = d.contracts.launch;
if (d.chain.id !== 91342) throw new Error("chain must be 91342");
if (L.protocolVersion !== 4) throw new Error("launch protocol must be V4");

const chain = {
  id: 91342,
  name: "GIWA Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: d.chain.rpcUrls } },
};
const client = createPublicClient({ chain, transport: http(d.chain.rpcUrls[0]) });
const block = await client.getBlockNumber();
console.log(`chain 91342 · block ${block} · slot ${d.slot}`);
console.log(`registry ${L.configRegistry}\nfactory  ${L.factory}\nfeePolicy ${L.feePolicy}`);

await sdk.verifyAmmoraV4CoreAtBlock(
  client,
  { configRegistry: L.configRegistry, launchFactory: L.factory, graduationAdapter: L.graduationAdapter, feePolicy: L.feePolicy },
  block,
);
console.log("core deployment verified at block", block.toString());

const next = await sdk.getAmmoraV4NextConfigId(client, L.configRegistry, block);
console.log("nextConfigId", next.toString());

for (const id of [1n, 6n, 10n, 67n]) {
  if (id >= next) continue;
  const e = await sdk.getAmmoraV4ConfigAtBlock(client, L.configRegistry, id, block);
  const split = sdk.previewAmmoraLaunchFeeDistribution(10_000n, e.config.creatorShareOfNonProtocolBps, false);
  const partnerBps = (e.config.cliffFeeBps * Number(split.partnerFee)) / 10_000;
  console.log(
    `config #${id} enabled=${e.enabled} cliffFee=${e.config.cliffFeeBps}bps ` +
    `creatorShare=${e.config.creatorShareOfNonProtocolBps}bps partnerEffective=${partnerBps.toFixed(2)}bps ` +
    `threshold=${formatUnits(e.config.migrationQuoteThreshold, 18)} WETH partner=${e.config.partnerRecipient}`,
  );
}
console.log("preferred owner fee 1.5% = 150bps — compare against the actual Config fees above; do not assume support.");

// Recent launch -> live quote + unsigned plan (never sent).
const head = block;
const logs = await client.getLogs({
  address: L.factory,
  event: sdk.ammoraLaunchFactoryV4Abi.find((x) => x.type === "event" && x.name === "LaunchCreated"),
  fromBlock: head > 5000n ? head - 5000n : 0n,
  toBlock: head,
});
if (!logs.length) throw new Error("no recent launches found to quote");
const latest = logs[logs.length - 1].args;
console.log(`recent launch token=${latest.token} curve=${latest.curve} config=#${latest.configId}`);

const curve = new sdk.AmmoraV4LaunchCurveClient(client, latest.curve, {
  launchFactory: L.factory,
  feePolicy: L.feePolicy,
});
const state = await curve.getStateAtBlock(block);
console.log(
  `curve status=${state.status} fee=${state.currentFeeBps}bps ` +
  `quoteReserve=${formatUnits(state.quoteReserve, 18)} threshold=${formatUnits(state.migrationQuoteThreshold, 18)}`,
);
if (state.status === 1) {
  const amountIn = 1_000_000_000_000_000n; // 0.001 WETH
  const quote = await curve.quoteExactInputAtBlock(amountIn, false, block);
  const fill = sdk.classifyAmmoraV4ExactInputFill(quote, false);
  console.log(
    `buy quote 0.001 WETH -> amountOut=${quote.amountOut} fee=${quote.fee} amountLeft=${quote.amountLeft} fill=${fill.kind}`,
  );
  const plan = await curve.planSwapExactInput({
    includedAmountIn: amountIn,
    baseForQuote: false,
    allowPartialFill: fill.allowPartialFill,
    slippageBps: 100,
    recipient: latest.creator, // plan-only recipient; nothing is signed or sent
    deadline: BigInt(Math.floor(Date.now() / 1000) + 1200),
  });
  console.log(
    `unsigned swap plan to=${plan.transaction.to} minOut=${plan.quote.minimumAmountOut} ` +
    `approval=${plan.approvalRequirement.token} spender=${plan.approvalRequirement.spender} amount=${plan.approvalRequirement.amount}`,
  );
  const progress = await curve.getMigrationProgressAtBlock(block);
  console.log(`graduation progress current=${progress.current} target=${progress.target} ready=${progress.ready} migrated=${progress.migrated}`);
}

// Unsigned creation plan against Config #67's actual creation fee (eth_call simulation only).
const cfg67 = await sdk.getAmmoraV4ConfigAtBlock(client, L.configRegistry, 67n, block);
const createTx = sdk.buildCreateAmmoraV4Launch(
  {
    name: "GIWA PUMP Verify",
    symbol: "GPVERIFY",
    metadataURI: "data:application/json,%7B%22name%22%3A%22GIWA%20PUMP%20Verify%22%7D",
    creatorMetadataURI: "data:application/json,%7B%22name%22%3A%22GIWA%20PUMP%20Verify%22%7D",
    tokenDecimals: cfg67.config.tokenDecimals,
  },
  67n,
  cfg67.config.poolCreationFee,
);
console.log(`unsigned create plan to=${L.factory} value=${createTx.value} dataBytes=${(createTx.data.length - 2) / 2}`);
try {
  await client.call({ account: latest.creator, to: L.factory, data: createTx.data, value: createTx.value });
  console.log("create simulation (eth_call) passed — nothing sent");
} catch (e) {
  console.log("create simulation (eth_call) reverted:", e.shortMessage || e.message);
}
console.log("READ-ONLY VERIFICATION COMPLETE — no transaction was signed or sent.");
