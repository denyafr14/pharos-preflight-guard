# SPEC — Pharos sponsored transactions on Atlantic Testnet (v0.19.0)

Source: official challenge starter kit
`code-tsao/pharos-sponsored-tx-challenge-starter-kit`, HEAD `efd46fd`
("Merge pull request #1 from code-tsao/fix/atlantic-v019-sponsorship"),
read and adapted 9 Dec 2026 with the user's explicit go.
Files used: `README.md`, `lib/sponsored_tx.js`, `lib/gas_sizer.mjs`,
`tracks/01-policy-contract/contracts/ISponsor.sol`,
`tracks/02-preflight-guard/preflight_guard.mjs`, `abi/contracts.json`,
`config.atlantic.json`. No private key was read or used; all work below
is offline signing/encoding + read-only RPC simulation.

Note on versions: the Notion challenge page says baseline v18.0; the
starter kit README says Atlantic v0.19.0. The kit is newer and is the
source used here.

## Network

- Chain ID 688689, native token PHRS, explorer https://atlantic.pharosscan.xyz/
- Public RPC https://atlantic.dplabs-internal.com (500 req / 5 min, max 64 pending txs/sender)

## Contracts (public addresses, testnet only)

| Role | Address |
| --- | --- |
| FaucetSponsor (Step 1 Warmup) | `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356` |
| TargetedSponsor (Step 2 Arena) | `0x78e4F60a08118F57b63f063bAC296cC38a4adA66` |
| SponsorRegistry | `0x6971878d08a820dcd2ac83a879752788ade4f6c5` |

## Type 0x53 envelope

EIP-2718 type `0x53`. RLP field order, signing digest and signed envelope:
`[chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value,
data, accessList, payer, payerData, yParity, r, s]` — 14 fields total.
Sender digest = `keccak256(0x53 || RLP(first 11 fields))`.
Only the sender signs; payer authorisation runs on-chain via `willPay`.

RLP canonical minimal integers: `0` encodes as `0x` (empty), leading
`0x00` bytes are stripped from `r`/`s` scalars (~1 in 128 signatures
starts with `0x00`; leaving them in is intermittently rejected).

## PaymentContext — 8 fields (ISponsor.sol)

Legacy 7-field definitions are obsolete on Atlantic.

| # | Field | Type |
| --- | --- | --- |
| 1 | chainId | uint256 |
| 2 | sender | address |
| 3 | nonce | uint64 |
| 4 | gasLimit | uint64 |
| 5 | maxFeePerGas | uint256 |
| 6 | effectivePriorityFeePerGas | uint256 |
| 7 | calls | Call[] (to address, value uint256, data bytes) |
| 8 | payerData | bytes |

`willPay(PaymentContext) returns (bool)`, selector `0x1e0cf379`,
signature `willPay((uint256,address,uint64,uint64,uint256,uint256,(address,uint256,bytes)[],bytes))`.

## Fee / quota rules (pinned by the starter kit README)

1. `willPay` commits during 0x53 validation, BEFORE the target call runs.
   If it returns true and the target later reverts (`status: 0x0`), quota
   still decrements and the Payer still pays `gasUsed`.
2. Quota is reserved upfront on `gasLimit * maxFeePerGas` (gasUsed is
   unknown inside `willPay`); SponsorRegistry settles actual
   `gasUsed * effectiveGasPrice` at block end. Default gas sizing:
   `ceil(eth_estimateGas * 1.20)`.
3. Fee proof must come from the receipt: `receipt.type` (`0x53`),
   `gasUsed * effectiveGasPrice`, sender balance delta, decoded Payer
   logs. Shared SponsorRegistry / Vault balance deltas alone are NOT
   valid proof on a shared testnet pool. A failed receipt alone cannot
   establish that an application reverted after approval — an
   execution-time sponsor decline can also fail and charge the sender.

## Preflight guard (track 02) — the three checks this scaffold mirrors

1. Sender account exists (confirmed nonce or balance > 0); otherwise
   `SENDER_NOT_ACTIVATED` — fund from the Atlantic faucet first.
2. SponsorRegistry pool watermark: `lockedBalanceOf(payer)` must be
   >= the configured minimum (kit default 0.5 PHRS).
3. Target simulation (`eth_call`) + tight +20% gas sizing, to block
   business-layer reverts BEFORE they burn on-chain quota.

## Accounts A / B / C (address pack, after registration)

- A: fixed quota — tampering & revert probes.
- B: fixed quota — KEEP CLEAN for the mandatory control transaction.
- C: zero quota — `payerData` spoofing & unauthorised rejection checks.

Public addresses for A/B/C (cohort_25 pack, received 9 Dec 2026;
private keys never leave the user's machine and are never read here):
A 0xAe77195837d60192270E714bd8642Df93678b4D7,
B 0x6d6fdB7bAE7C24f997728130093F6c97fBB0F847 (keep clean for control tx),
C 0xfbE301316E4A87647f5b0d538Cc385a62e118c57.
They are wired into config.example.json as allowedSenders.
Note: sponsorship was NOT ready yet when the pack arrived — Code Cao
will email again when it is ready. Warmup: the sender account must exist
on-chain first — receiving faucet funds creates it, even at nonce zero.

## What is still NOT known

- The deployed reference-app target address and its success/revert
  calldata (`PHAROS_REFERENCE_APP`, `run(1)` succeeds / `run(0)`
  reverts by default in the kit) — to be set once announced.
- A/B/C public addresses in config (only the pack's private keys exist
  locally, in `~/workspace/pharos/cohort_25.env`, never read here).
- Live on-chain `willPay` behaviour for the real sponsors — only
  eth_call simulation has been run so far; no tx has been broadcast.

## Step 2 (announced 9 Dec 2026, starter kit v0.20.0)

- ChallengeSponsor: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
  (`contracts/ChallengeSponsor.sol` in the kit). Budgets verified
  on-chain 9 Dec ~22:26 WIB, block 34260331: A 0.02 PROS, B 0.01 PROS,
  C 0 PROS. Locked balance 409.999863 PROS, gas-price cap 20 gwei,
  not paused. A and B have independent budgets; C has none.
- ReferenceApp (Step 2 target):
  `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` — `run(n)` succeeds for
  `n > 0`, `run(0)` reverts with `ZeroInput()`.
- ChallengeSponsor separates a decline (no `QuotaReserved` log, budget
  unchanged) from an approved call whose target reverted (`QuotaReserved`
  log, budget reduced). At least one boundary needs on-chain evidence
  (receipt, or `remainingBudgetWei` readings at stated block heights
  before/after); the other can be a reproducible preflight decision.
  B's successful control does not count as a boundary.
- The kit's quota exercises refuse to run without
  `PHAROS_CHALLENGE_SPONSOR` and never fall back to TargetedSponsor.
- Deadlines (announcement): Wed 16 Dec 23:59 UTC+8 — email requests
  (allowlist, Track 1 funding, BYO wallets) to code@pharos.xyz;
  Sat 19 Dec 23:59 UTC+8 (15:59 UTC) — final submissions via
  https://forms.gle/MZh3wVj4VYKg8qb36. Note: this moves the final
  deadline from the original 17 Dec in the Notion page.
- This scaffold is now pointed at ChallengeSponsor (sponsorAddress /
  willPayAddress in config.example.json) with ReferenceApp allowlisted
  as a target. The example tx still uses dummy sender 0x1111…, so
  `check` on it now correctly DENYs with SENDER_NOT_ALLOWLISTED;
  real exercises must use A/B/C as sender.
