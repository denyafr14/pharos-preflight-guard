# SUBMISSION_PROOF.md — Preflight Guard / Monitor (CLI)

> Evidence from the real on-chain exercises, run 9 Dec 2026 on Pharos
> Atlantic Testnet (chain 688689, token PROS, starter kit v0.20.0).
> Explorer: https://atlantic.pharosscan.xyz/
> Full machine-readable evidence: starter-kit `evidence/challenge-01-isolation.json`,
> `evidence/challenge-02-ledger-forensics.json`, `evidence/b-control.json`.

## What I built

- **Track:** Preflight Guard / Monitor (SDK or CLI)
- **Repo:** https://github.com/denyafr14/pharos-preflight-guard
- **Commit:** 354ed361f468f00fb8c43dbe96d47daa084d49d3
- **What it does (2–3 sentences):** A CLI that simulates a transaction on
  Atlantic Testnet, checks it against a sponsor quota policy (allowlist,
  per-sender + global daily caps, gas/price ceilings, revert-cost rule),
  rejects quota-draining txs before sending, and monitors sponsored txs
  on-chain afterwards, recording real quota consumed. Its 0x53 adapter
  implements the real PaymentContext (8 fields) and willPay
  (selector 0x1e0cf379) from the official starter kit.

## Accounts (from the Pharos address pack, cohort_25)

- **Account A:** `0xAe77195837d60192270E714bd8642Df93678b4D7` (experiments)
- **Account B:** `0x6d6fdB7bAE7C24f997728130093F6c97fBB0F847` (clean control)
- **Account C:** `0xfbE301316E4A87647f5b0d538Cc385a62e118c57` (zero budget)
- **ChallengeSponsor:** `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- **ReferenceApp (target):** `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`
  (`run(n)` succeeds for n > 0, `run(0)` reverts with `ZeroInput()`)

## Budgets (ChallengeSponsor `remainingBudgetWei`)

| Account | Before (block 34260331) | After exercises (block 34260738) |
| --- | --- | --- |
| A | 0.02 PROS | 0.0185 PROS (spent 0.0015 = one revert reserve) |
| B | 0.01 PROS | 0.00946523 PROS (one control call, 0.00053477 reserved) |
| C | 0 PROS | 0 PROS |

## On-chain proof

### Boundary 1 — identity / call isolation (challenge 01, allPassed)

- **C spoof (declined):** `0x70a43ca60c1a7bf84474d4d1df266eb368faa82c7e75e7e537832e576c162d95`
  — block 34260605, type 0x53, status REVERTED (0x0), classification
  `SPONSOR_DECLINED_AT_EXECUTION`, fee bearer = sender C, sender paid
  0.00002912 PROS gas. C's budget unchanged (0).
- **A tamper (declined):** `0xe718f0703be188e21a807f4f73093184e4b5fa0dd92ba977075e524b4e4a1294`
  — block 34260619, type 0x53, status REVERTED (0x0), classification
  `SPONSOR_DECLINED_AT_EXECUTION`, fee bearer = sender A, sender paid
  0.000027399 PROS gas. A's budget intact at 0.02 after this step.
- **B control (sponsored success):** `0x9110cedfc7fe21de04a9e4fde0e656e83105f21e71b9658412580dabafeca672`
  — block 34260636, type 0x53, status SUCCESS (0x1), classification
  `SPONSORED_EXECUTION_SUCCESS`, gasUsed 34266, fee 0.000034266 PROS
  paid by the Payer via SponsorRegistry, sender B balance delta 0,
  `QuotaReserved` log: reserved 0.00053477, B remaining 0.00946523.
  This is the mandatory Account B control transaction.

### Boundary 2 — revert still burns quota (challenge 02, allPassed)

- **A approved `run(0)` revert:** `0x6ade9cf54c0e24ea97eb3fbf982e8a0aabc85b4cf94af2d00882696f63b904c9`
  — block 34260685, type 0x53, status REVERTED (0x0), classification
  `SPONSORED_EXECUTION_REVERTED`, fee bearer = Payer (ChallengeSponsor),
  sender A balance delta 0. willPay approved it, the target reverted,
  and A's budget still fell 0.02 → 0.0185 PROS.
- **A direct (non-sponsored) call, contrast:** `0xb0afbd2825eee360d03f22c5e76787b74e5ca60ac7edc7f596c5352407bae8a1`
  — block 34260702, status SUCCESS (0x1), classification
  `SELF_PAID_STANDARD_TX`, sender A paid 0.00002995 PROS himself,
  A's ChallengeSponsor budget untouched by this tx. B's budget is
  independent of A's (unchanged by challenge 02).
- **B control reused:** same hash as Boundary 1
  (`0x9110…a672`), B budget intact at 0.00946523.

### Preflight decisions (this tool, off-chain, reproducible)

- `npm test` — 76/76 PASS (policy, quota, 0x53 adapter sign/decode/willPay, generic config, composable rules, willPay re-check, Sonnet audit fail-closed fixes + reservation cost + monitor cursor + quota lock + custom rule injection)
- `node src/cli.js boundaries` — 8/8 PASS (B1 ALLOW, B2 sender-not-allowlisted,
  B3 target-not-allowlisted, B4 gas-cap, B5 revert-cost, B6 per-sender cap,
  B7 gas-price cap, B8 global cap)
- `node src/cli.js check --tx examples/tx-allowed.json` — ALLOW, est. cost
  0.00021 PHRS (dummy sender example; real sender A/B/C are allowlisted
  in `config.example.json`)

## Reproduction

```bash
git clone https://github.com/denyafr14/pharos-preflight-guard
cd pharos-preflight-guard
npm install
npm test
node src/cli.js boundaries
node src/cli.js check --tx examples/tx-allowed.json
```

On-chain exercises (starter kit v0.20.0, needs A/B/C keys in `.env` — never committed):

```bash
./lab preflight
npm run challenge:01 -- --broadcast
npm run challenge:02 -- --broadcast
./lab proof-pack
```

## Confirmations

- [x] Repo contains zero private keys or `.env` files. (TODO: verify again with `./lab proof-pack` before submitting.)
- [ ] If accepted, Pharos may merge my code into PharosNetwork/examples with credit.
