# Preflight Guard / Monitor (CLI)

**Track:** Preflight Guard / Monitor (SDK or CLI) — Pharos **“Build Gasless on Pharos”**
developer challenge, 7–17 Dec 2026, Atlantic Testnet (chain ID 688689).

A reusable sponsorship tool that **simulates a transaction before sending it,
checks it against a sponsor quota policy, rejects txs that would drain the
sponsor's quota, and monitors sponsored txs on-chain afterwards** — so a
sponsor can offer gasless txs without being griefed.

## What it does

| Step | What happens |
| --- | --- |
| `check` | `eth_call` + `eth_estimateGas` against the Atlantic RPC (read-only, nothing is sent), then the policy engine decides **ALLOW / DENY** with machine-readable reasons and the estimated quota cost. Exit code 0 = ALLOW, 1 = DENY. |
| `monitor` | Polls new Atlantic blocks, prints every tx from a watched sender or to the sponsor address, fetches its receipt, and records real gas used × gas price into the daily quota tracker. |
| `boundaries` | Runs the 8-case off-chain boundary suite (B1–B8): allow, allowlist denies, gas cap, gas-price cap, global cap, per-sender cap exhaustion, and the revert-cost rule. |

### The policy (src/policy.js + src/rules/)

- **Allowlist** of senders and targets; **blocklist** of targets.
- **Per-tx ceilings:** max gas, max gas price, max native value (default 0 — sponsored txs move no PHRS).
- **Daily quota, in gas AND in PHRS-wei:** per-sender cap and global cap. A tx must pass both.
- **Revert-cost rule** (challenge Notion §2): an application-level revert still consumes sponsor quota and charges gas. So a tx that simulation says will revert is **DENIED sponsorship** — but the CLI still reports the cost it *would* have burned, so the saving is visible.
- **Rule composition:** each check above is a rule module under `src/rules/` (see `src/rules/index.js` for the interface). Config `rules` selects which run, in which order; a custom rule is one module + one name in config. `evaluatePolicy()` reports the rules it ran.
- **Quota headroom:** config `quotaHeadroom` (0.10 in the example) reserves that fraction of each daily cap for in-flight txs; preflight denies once usage would cross the reserve line.

Quota usage is persisted in `.preflight-state.json` (aggregate gas/cost only,
UTC-day scoped) and resets on a new UTC day.

## What changed in the fix pass (validator feedback, 9 Dec 2026)

Three independent validators scored Track 2 Reusability 3–5/10 (hardcoded
sponsor addresses and challenge caps, monolithic non-abstracted checks) and
named two attacks the guard did not cover: MEV sandwiching / gas-price
movement in the gap between `eth_call` simulation and submission, and
coordinated multi-sender drains timed to poll-monitor lag. The fixes:

1. **Generic config layer.** Every network value — chain ID, RPC URL, token
   symbol, sponsor / willPay / registry / reference-app addresses, every
   cap, the estimate buffer, the poll interval, the quota headroom, and the
   enabled rule set — now comes from the config file or env vars and is
   validated at startup with a clear error naming the missing key
   (`src/config.js`). There are no network-specific defaults in code; the
   policy defaults are fail-closed (all caps 0, empty allowlists — a
   policy with nothing configured approves nothing). `config.example.json`
   is the documented Pharos Atlantic example. `src/` contains zero
   hardcoded sponsor addresses or challenge caps (verified by grep and by
   a regression test in `test/fix-pass.test.js`).
2. **Composable rules.** The policy checks are now rule modules under
   `src/rules/` — `allowlist`, `gasCap`, `gasPriceCap`, `valueCap`,
   `dailyQuotaGas`, `dailyQuotaCost`, `revertCost` — behind one documented
   interface (`{ name, description, check(ctx) -> string[] }`, see
   `src/rules/index.js`). The engine (`src/policy.js`) only computes the
   numbers and runs the configured set. A developer adds a rule by writing
   one module and naming it in config `rules`; removing one is deleting
   its name. Behaviour is identical for the current config (23 pre-existing
   tests + 8 boundaries still pass unchanged).
3. **Simulation-vs-submission gap — mitigated, not removed.** The estimate
   buffer is now configurable (default 1.20x, the guide's sizing) and the
   policy checks the *buffered* gas figure — the gasLimit that would
   actually be encoded — instead of the raw estimate. The `maxFeePerGas`
   that would be encoded is clamped to the policy ceiling, and the adapter
   enforces the same ceiling again at encode time
   (`signSponsoredTransaction` / `encodeSponsoredTx` throw instead of
   signing an over-ceiling tx). `src/preflight.js` re-runs simulation +
   policy + `willPay` immediately before signing and aborts with
   `RECHECK_CHANGED` if the decision flipped or the numbers moved;
   `verifyBeforeSign()` is the hook a signing caller uses (the CLI itself
   never signs). See "Known limitations" for what this cannot fix.
4. **Monitor lag / multi-sender drain — mitigated, not removed.** The poll
   interval (`pollIntervalMs`, default 15 s) and a quota-headroom reserve
   (`quotaHeadroom`, default 0, 0.10 in the example config) are now
   configurable. Preflight denies once usage would pass
   (1 − headroom) of a daily cap, reserving the rest for txs already in
   flight that the monitor has not seen yet; the monitor warns
   (`WARNING quota headroom breached`) when usage enters the reserve.
   The on-chain sponsor remains the only atomic guard.

## Reuse proof (10 Dec 2026)

The fix pass made the tool configurable; a reuse-proof campaign then
*proved* it, six ways — see **[REUSE-PROOF.md](REUSE-PROOF.md)** for the
full record (commands, results, failures included):

- **A.** Different sponsor (TargetedSponsor), config only — live ALLOW.
- **B.** Different target (SponsorRegistry), config only — live simulation
  + policy ALLOW; sponsor correctly declines the non-sponsored call.
- **C.** Different chain (local anvil 31337, token LOCAL, mock sponsor) —
  live ALLOW with willPay=true; reverts/stranger correctly DENY.
- **D.** New rule (`selectorAllowlist`) added with one file + one registry
  line + one config name; engine untouched.
- **E.** An independent project imports it as a library and runs a live
  preflight (ALLOW) — and found a real bug: the willPay simulation ran
  without a `from`, so sponsors enforcing `ctx.sender == msg.sender`
  always declined. Fixed, with a regression test.
- **F.** Independent re-validation by two models: reusability **8/10**
  (up from 3–5/10 pre-fix); both pick Track 2.

Still unproven (adoption facts, not code facts): reuse on a second real
public chain, and reuse by an actual third-party developer.

## Known limitations (honest list — these are mitigations, not fixes)

- **Simulation can go stale before inclusion.** Even a re-check that
  passes describes one moment. Between signing and inclusion, contract
  state can change (a storage slot flips, a loop bound grows), the gas
  price can move, or another sender can drain quota. The buffer, the
  encode-time ceiling and the re-check shrink that window; they cannot
  close it. Only the on-chain sponsor — `willPay` during 0x53 validation
  — can atomically refuse a tx at inclusion time. Never treat an ALLOW
  as a guarantee.
- **The monitor cannot enforce caps atomically.** It polls (default every
  15 s) and only sees a tx after it is on-chain. A coordinated burst of
  senders can land inside one poll interval and exceed a daily cap before
  the monitor — or preflight, which reads the same local counters —
  notices. The headroom reserve narrows the window; it is not
  enforcement. If caps must hold exactly, enforce them in the sponsor
  contract on-chain (Track 1), not here.
- **A passing `eth_call` is not a passing `willPay`.** The preflight
  `willPay` check is a simulation: it reports what `willPay` *would*
  return at that block. On-chain, `willPay` runs during validation and
  its stateful quota writes commit even if the target call later reverts.
  A simulation that returns true can still be declined on-chain (quota
  moved, sponsor paused), and a simulation failure is reported as
  unavailable, not as a DENY.
- **Gas estimates are not guarantees.** `eth_estimateGas` can
  under-estimate state-dependent execution (variable-length loops,
  storage collisions, SSTORE refunds). The 1.20x buffer absorbs ordinary
  variance; a pathological tx can still burn more than the sized limit.
  The per-tx gas cap bounds the damage, it does not prevent it.
- **Local quota counters are not shared state.** The `.preflight-state.json`
  counters only know what this CLI has seen (its own checks and its own
  monitor polls). Another operator, or txs the monitor missed during an
  RPC outage, do not appear in them. Treat the counters as a local
  tripwire, not as the sponsor's real quota — the sponsor's
  `remainingBudgetWei` / `lockedBalanceOf` readings are the truth.


## Why ethers v6

One dependency, `ethers` v6: it is the library the Pharos docs / Foundry
workflow already assumes, it gives `JsonRpcProvider`, `eth_call`,
`estimateGas` and fee data in a few lines, and its `formatEther` keeps the
quota math readable. No viem, no extra test framework — tests use Node's
built-in `node:test`.

## Quick start

```bash
npm install
npm test                    # unit tests (policy, quota, adapter, fix-pass)
node src/cli.js boundaries  # 8 boundary cases, expect 8 PASS

cp config.example.json config.json   # REQUIRED — every network value lives here
cp .env.example .env                 # optional; sponsor/willPay stay blank until Quickstart

# Simulate + policy-check a tx (nothing is sent):
node src/cli.js check --tx examples/tx-allowed.json --config config.example.json
node src/cli.js check --tx examples/tx-denied-gas-cap.json --offline --config config.example.json   # expect DENY, exit 1
node src/cli.js check --tx examples/tx-denied-not-allowlisted.json --config config.example.json
node src/cli.js check --tx examples/tx-allowed.json --offline --config config.example.json   # no RPC, policy on declared gasLimit
node src/cli.js check --tx examples/tx-allowed.json --show-adapter --config config.example.json  # adapter status
node src/cli.js check --tx examples/tx-allowed.json --no-recheck --config config.example.json  # skip the pre-sign re-check

# Monitor (polls Atlantic RPC; --once does a single poll and exits):
node src/cli.js monitor --once --config config.example.json
node src/cli.js monitor --sender 0x1111111111111111111111111111111111111111 --interval-ms 15000 --config config.example.json
```

Configuration is **required**: without `--config` (and without the env
vars in `.env.example`), the CLI fails at startup with a clear error
naming the missing key — there are no hardcoded chain / sponsor / cap
defaults in `src/`. The policy is fail-closed: with an empty policy the
allowlists are empty and every tx is DENIED. The example policy
allow-lists the real A/B/C accounts and the ReferenceApp target; the
example tx still uses dummy sender `0x1111…1111`, so `check` on it
correctly DENYs with `SENDER_NOT_ALLOWLISTED` — use a real A/B/C sender
for an ALLOW.

## Configuration

| Key | Env var | Meaning / default |
| --- | --- | --- |
| `chainId` | `PHAROS_CHAIN_ID` | **Required.** Chain ID of the network. |
| `rpcUrl` | `PHAROS_RPC_URL` | **Required.** HTTP(S) RPC endpoint. |
| `tokenSymbol` | `PHAROS_TOKEN_SYMBOL` | **Required.** Native-token symbol for cost display (e.g. `PROS`). |
| `explorer` | `PHAROS_EXPLORER` | Block-explorer base URL (optional, display only). |
| `sponsorAddress` | `SPONSOR_ADDRESS` | Sponsor / payer contract (optional; `challengeSponsorAddress` is an accepted alias). |
| `willPayAddress` | `WILLPAY_ADDRESS` | `willPay` policy contract for the preflight `willPay` check (optional; skipped when unset). |
| `targetedSponsorAddress` | `TARGETED_SPONSOR_ADDRESS` | Second sponsor, for reference (optional). |
| `sponsorRegistryAddress` | `SPONSOR_REGISTRY_ADDRESS` | Sponsor registry (optional). |
| `referenceAppAddress` | `REFERENCE_APP_ADDRESS` | Reference-app target (optional). |
| `stateFile` | `PREFLIGHT_STATE_FILE` | Daily quota state file (default `./.preflight-state.json`). |
| `estimateBuffer` | `PHAROS_ESTIMATE_BUFFER` | Gas sizing buffer, > 1 (default `1.2` — the guide's sizing). |
| `pollIntervalMs` | `PHAROS_POLL_INTERVAL_MS` | Monitor poll interval, ≥ 1000 ms (default `15000`). |
| `quotaHeadroom` | `PHAROS_QUOTA_HEADROOM` | Fraction of each daily cap held in reserve, [0, 1) (default `0`; `0.1` in the example). |
| `rules` | `PHAROS_RULES` | Enabled rule names, comma-separated in env (default: all built-in rules, canonical order). |
| `policy` | — | The policy object: allowlists, blocklist, per-tx ceilings, daily caps (see `config.example.json`; fail-closed defaults — every cap must be set). |

Precedence: CLI flags > env vars > config file > generic defaults. Unknown
config keys, unknown policy keys, unknown rule names, bad addresses and
out-of-range numbers all fail loudly at startup.

## The 0x53 adapter — IMPLEMENTED from the official starter kit

Native sponsored txs are type **0x53** with an **8-field PaymentContext**
and a **willPay** policy contract (selector `0x1e0cf379`). The full spec is
now in `SPEC.md`, taken from the official starter kit
(`code-tsao/pharos-sponsored-tx-challenge-starter-kit`, HEAD `efd46fd`,
Atlantic v0.19.0).

`src/sponsored/adapter.js` implements it: `buildPaymentContext()` with the
real field order from `ISponsor.sol`, `signSponsoredTransaction()` /
`encodeSponsoredTx()` with the starter kit's 0x53 RLP encoding (14 fields,
canonical minimal integers), `decodeSponsoredTransaction()`, and
`checkWillPay()` as an eth_call simulation against the real sponsor
contracts. Sponsor addresses are NOT hardcoded in the adapter — they come
from config (`config.example.json`: ChallengeSponsor `0xfa21…431B` as
sponsor/willPay, TargetedSponsor `0x78e4…adA66`, SponsorRegistry
`0x6971…6c5`) and are passed in as arguments. `encodeSponsoredTx` /
`signSponsoredTransaction` take an optional `maxFeePerGasCap` and throw
instead of signing a tx whose fee exceeds the policy ceiling.

Still blocked (not the adapter):

- Pre-activated A/B/C test accounts → put their **addresses** (never private
  keys) in `config.json` → `policy.allowedSenders` / `allowedTargets`.
  Account B must stay clean for the mandatory control tx.
- The deployed reference-app target + its success/revert calldata.

## Project layout

```
src/
  cli.js            commands: check / monitor / boundaries
  config.js         env + config.json, validated at startup (no hardcoded network values)
  policy.js         policy engine (pure, tested) + fail-closed defaults + validation
  rules/            composable rule modules + registry (allowlist, gasCap,
                    gasPriceCap, valueCap, dailyQuotaGas, dailyQuotaCost, revertCost)
  addresses.js      shared address helpers
  preflight.js      simulate → policy → re-check before signing; verifyBeforeSign hook
  quota.js          persistent daily quota tracker (JSON state file) + headroom helper
  simulator.js      read-only eth_call + estimateGas simulation, buffered gas sizing
  monitor.js        block polling, receipt fetching, quota recording, headroom warnings
  boundaries.js     8-case boundary suite (shared by CLI and tests; policy from config.example.json)
  sponsored/
    adapter.js      0x53 / PaymentContext / willPay — implemented, see SPEC.md
test/
  policy.test.js         14 policy tests incl. revert-cost + caps
  quota-adapter.test.js  quota persistence/day-reset + adapter sign/decode/willPay
  fix-pass.test.js       21 fix-pass tests: config validation, rule composition,
                         buffer + encode ceiling + re-check abort, headroom,
                         no-hardcoded-values regression guard
examples/
  tx-allowed.json, tx-denied-gas-cap.json, tx-denied-not-allowlisted.json
config.example.json  .env.example  SUBMISSION_PROOF.md
```

## Safety

- **Testnet only. No mainnet. No real funds.**
- This CLI **never sends a transaction and never needs a private key**.
  Do not put private keys, `.env` files, or seed phrases in this repo —
  the submission form requires confirming the repo contains zero of them.
