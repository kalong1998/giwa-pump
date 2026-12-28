# GIWA PUMP — Ammora token launchpad (GIWA Sepolia)

A token launchpad for **GIWA Sepolia testnet (chain ID 91342)** built with the
Ammora TypeScript SDK. Wallet connection, token creation, bonding-curve buys
and sells, and a graduation view — with every transaction kept in **preview**
(quote, expected fees, full transaction plan) until the user explicitly
confirms and signs in their own wallet.

Project preferences used for this build:

```json
{ "name": "GIWA PUMP", "preferredOwnerFeePercent": 1.5 }
```

## ⚠️ About the preferred 1.5% owner fee — read first

Fees are **not** set by this frontend. They are fixed by the immutable
on-chain **Config** a launch uses (`cliffFeeBps` total curve fee, plus the
creator/partner split of the non-protocol share). This app therefore:

- reads the actual fee schedule from the Config you load and shows the total
  curve fee, the protocol/creator/partner split (via the SDK's
  `previewAmmoraLaunchFeeDistribution`), and the partner/owner **effective**
  fee as a % of trade input;
- checks the preferred **1.5% (150 bps)** against both the total curve fee
  and the partner-effective fee, and says plainly when it is **not supported**
  by that Config;
- offers **supported fee presets** — fee schedules actually read from enabled
  on-chain Configs (bounded sample: first 12 + latest 12 Config IDs, labelled
  as a sample) — for the operator to choose;
- lets the operator register their **own** Config cloned from a template with
  a chosen preset fee and their own wallet as partner/leftover/LP recipient
  (preview + simulation first, immutable once registered).

It never silently reprices a launch to 1.5%, and it never sends partner fees
to a recipient you have not seen: if the Config's `partnerRecipient` is not
your wallet, the UI flags it in red before creation.

Example of what the chain actually contains (read 28 Dec 2026, block
45,089,422 — re-check live in the app): Config #67 charges a 1.00% total
curve fee with a 30% creator share, so the partner/owner effective fee is
≈0.56% of trade input; Config #1/#10 charge 1.25% total with an 80% creator
share (≈0.20% partner-effective). Neither equals 1.5%.

Also blocked: **Config #6** (hash
`0x6048908774397e0691bb0e19f72dabb790eb0d892d6081d3622b39e7f738e667`) is
known not to graduate and is disabled in this app for new launches, per
Ammora's graduation-safety guidance. Note that many existing Configs have
tiny graduation targets (e.g. 0.05 WETH) inherited from test templates —
Ammora's recommended profile is **6.5 WETH** net quote reserve. The app
warns when a template target is below that; registering a clone inherits the
template's supply/curve/target, so review the full plan before signing.

## Stack

- `@ammora-protocol/sdk@0.4.4` — **exact** version, pinned in
  `package.json` + lockfile (Math 0.3.0 comes with it)
- `viem@2.55.18` (exact), Vite + strict TypeScript, no backend
- Deployment addresses come only from the SDK's pinned catalog
  (`giwaSepoliaAutoRouteDeployment`, slot `v4-auto-route-20260917`):
  registry `0x6d043014972b87406C4757a5f2d655A24e0b0aF9`,
  factory `0x35353a2Dab7426EcCAe6f5FB267702a542ab68fA`,
  fee policy `0x17B44C14F640fD429740FA3220f47a567c62725C`,
  WETH `0x4200000000000000000000000000000000000006`.
  The app verifies the core bindings on-chain (`verifyAmmoraV4CoreAtBlock`)
  before trusting a Config or curve.

> Docs note: docs.ammora.org guides currently describe SDK 0.4.3; this build
> follows your instruction to pin **0.4.4**. One example helper in the 0.4.3
> docs (`inspectExactInputAtBlock`) is not present in the published 0.4.4
> package, so quotes use `quoteExactInputAtBlock` +
> `classifyAmmoraV4ExactInputFill` from the installed SDK instead.

## Local setup

Requires Node 20+ (Node 24 recommended, matching Ammora's guides).

```bash
cd giwa-pump-launchpad
npm install --save-exact @ammora-protocol/sdk@0.4.4   # already pinned; keeps it exact
npm ci --ignore-scripts                               # or: npm install
npm run dev                                           # http://127.0.0.1:5173
```

Production build / preview:

```bash
npm run build
npm run preview                                       # http://127.0.0.1:4173
```

Read-only live verification (sends nothing):

```bash
npm run verify:readonly
```

Optional `.env` (see `.env.example`): `VITE_GIWA_RPC_URL`,
`VITE_DEFAULT_CONFIG_ID`, `VITE_DEFAULT_CURVE`. No private keys anywhere —
signing is always done by the connected browser wallet. WalletConnect is not
bundled because it needs an operator project ID; injected wallets
(MetaMask/Rabby/mobile wallet browsers) work out of the box.

## Testnet walkthrough

1. **Fund a test wallet.** Get GIWA Sepolia test ETH from the official GIWA
   faucet (linked from docs.ammora.org). Testnet ETH has no real value.
2. **Connect + switch.** Open the app, *Connect wallet*, and switch to GIWA
   Sepolia (91342) when prompted. The header shows your test ETH balance.
3. **Choose your launch policy (operator).**
   - *Scan supported fee presets* to see fee schedules that exist on-chain,
     then pick one — or type a Config ID you already own and *Load Config*.
   - Read the fee panel: total curve fee, split, partner-effective fee, and
     whether your preferred 1.5% is supported. Check `partnerRecipient`.
   - If the recipient is not you, use *Preview registering my own Config…*
     to clone the template with the preset fee and your wallet as recipient.
     Review the plan (supply, graduation target, hash), tick the explicit
     confirmation, sign, and the new Config loads automatically.
   - Tick **“I approve this exact Config…”** — creation stays locked until
     you do.
4. **Create a token.** Enter name, symbol and a public metadata URI
   (https/ipfs/data JSON). *Preview token creation* simulates the call and
   shows the creation fee, gas estimate and full plan. Confirm explicitly,
   sign in your wallet, and the token + curve addresses are read from the
   confirmed receipt and opened as a market.
5. **Wrap some ETH → WETH.** Curve buys pay in WETH; native ETH pays gas.
   Use the wrap preview (e.g. 0.01 ETH) and confirm.
6. **Buy on the curve.** With a market loaded (or pick one from *Recent
   launches*), enter a WETH amount, keep slippage sane (default 100 bps),
   and *Quote & preview trade*. You see expected/minimum output, the curve
   fee and its protocol/creator/partner split, fill kind, and whether an
   exact-amount approval is needed first. Confirm → sign approval (exact
   amount, never unlimited) → the app re-quotes and stops if the minimum got
   worse than previewed → sign the swap.
7. **Sell.** Toggle *Sell*, enter the token amount, quote and preview the
   same way. Partial fills are rejected — reduce the amount if told to.
8. **Graduation.** The graduation panel shows net quote reserve vs target.
   Reaching the target only makes the curve *Ready to migrate*; use
   *Preview migration* for the separate permissionless migration
   transaction, confirm, and the canonical pool is read from the receipt.
   A final buy that hits the boundary shows consumed vs unused input —
   unused WETH stays in your wallet.
9. **Terminal-dust safety.** If a quote returns zero output at the curve
   end, the app stops before any approval and tells you to ask the operator
   for a different amount. Do not raise slippage to force it.

## Safety rules baked in

- Preview → explicit checkbox → wallet signature, for **every** write
  (register Config, create, approve, swap, wrap, migrate).
- Exact-amount approvals only; re-quote after approval; abort if the
  minimum output worsened.
- Curves are authenticated against the reviewed factory + fee policy at the
  snapshot block before quoting/trading.
- Receipts are parsed with SDK parsers and reconciled (Config ID/hash,
  swap amounts, canonical pool) — addresses are never predicted.
- No automatic retries of uncertain transactions; failures tell you to
  re-quote and preview again.
- No seed phrases, private keys, or API secrets in the browser bundle.

## Verification performed for this build

- `npm run typecheck` and `npm run build` pass.
- `npm run verify:readonly` against live GIWA Sepolia: core deployment
  verified, Configs #1/#6/#10/#67 fees read, a live curve quoted
  (0.001 WETH buy, fee and fill classified), an unsigned swap plan built,
  graduation progress read, and a token-creation plan simulated via
  `eth_call`. **No transaction was signed or sent** during verification —
  live create/trade/graduate still need your wallet confirmations in the
  walkthrough above.

## References

- Launchpad guide: https://docs.ammora.org/guides/launchpad
- SDK quickstart: https://docs.ammora.org/guides/sdk-quickstart
- Fee sharing: https://docs.ammora.org/guides/fee-sharing
- Graduation safety: https://docs.ammora.org/ai/launchpad-graduation-safety.md
