# Reuse Proof — Track 2 (Preflight Guard)

**Question:** is this tool genuinely reusable by another developer, or only a
challenge demo? **Answer after this campaign: reusable, proven six ways**
(see the verdict table at the bottom). This file records every proof with the
exact command, what changed vs the submission config, the result, and where
the evidence lives. Failures and partials are recorded, not hidden.

**Baseline before this campaign:** `npm test` 44/44, `boundaries` 8/8,
generic config layer + 7 composable rules (fix pass, 9 Dec 2026).
**After this campaign:** `npm test` **51/51**, `boundaries` 8/8.
Pre-fix validator reusability scores were 3–5/10 (grok-4.7: 5, grok-4.6: 3,
minimax-m2.7: 5). Post-campaign re-validation (Proof F): **8/10 from both
models that answered**.

**Scope / safety:** everything below is read-only (`eth_call`,
`eth_estimateGas`, local anvil) or local-only. Nothing was broadcast, nothing
deployed to Atlantic or any public chain, account B was never used, no A/B/C
budget was spent, no private key was read or used. The only keys involved are
anvil's public well-known local test accounts (unlocked, local chain only).

**What changed in the repo during this campaign** (verified with
`sha256sum -c` against the pre-campaign snapshot in
`../reuse-proof/logs/src-baseline.sha256` — exactly 4 files changed, 2 added):
- `src/sponsored/adapter.js` — willPay `from` fix (Proof E finding).
- `src/boundaries.js` — harness fix: dummy sender/target overlay for any
  policy, not just the default example (Proof A finding).
- `src/rules/index.js` — one registration line for the new rule (Proof D).
- `test/quota-adapter.test.js` — regression test for the willPay `from` fix.
- New: `src/rules/selector-allowlist.js`, `test/rule-selector-allowlist.test.js`.
- Also: `config.example.json` (new rule added to the example `rules` list —
  it is a no-op without its env var) and `package.json` (test script now
  runs the new test file).
- `SUBMISSION_PROOF.md` was **not** touched — its on-chain facts are unchanged.

---

## Proof A — Config portability: different sponsor, same code — PASS

**Changed vs submission config:** config file only. Sponsor/willPay switched
from ChallengeSponsor `0xfa21…431B` to **TargetedSponsor**
`0x78e4F60a08118F57b63f063bAC296cC38a4adA66`; caps changed (max gas 150k,
max gas price 5 gwei, per-sender daily 300k gas / 0.005 PROS); estimate
buffer 1.5x; headroom 0.2. Zero code changes.
Config: `../reuse-proof/configs/proof-a-targeted-sponsor.json`
Tx: `../reuse-proof/configs/tx-run1-a.json` (A → ReferenceApp `run(1)`, 1 gwei)

```bash
node src/cli.js check --tx ../reuse-proof/configs/tx-run1-a.json --config ../reuse-proof/configs/proof-a-targeted-sponsor.json
node src/cli.js check --tx ../reuse-proof/configs/tx-run1-a-expensive.json --config ../reuse-proof/configs/proof-a-targeted-sponsor.json
node src/cli.js boundaries --config ../reuse-proof/configs/proof-a-targeted-sponsor.json
node src/cli.js monitor --once --config ../reuse-proof/configs/proof-a-targeted-sponsor.json
```

**Result** (log: `../reuse-proof/logs/proof-a.log`):
- Before the willPay fix: online check DENY, reason `WILLPAY_DECLINED`
  only — that was the simulation artifact described under Proof E.
- After the willPay fix: **ALLOW, willPay=true, recheck unchanged**
  (est. gas 29,022 raw / 43,533 buffered at 1.5x, cost 0.000043533 PROS).
  Same tx under ChallengeSponsor with identical caps: **ALLOW, willPay=true**.
- Same tx at 10 gwei (above the new 5 gwei cap): DENY with
  `GAS_PRICE_TOO_HIGH` (encode clamped to the 5 gwei ceiling).
- Offline policy-only check: ALLOW.
- Boundaries under the new config: **8/8** (after the harness fix below).
- Monitor `--once`: connected, chain 688689, latest block 34265796,
  0 watched txs, quota state clean.

**Finding (harness, fixed):** boundaries initially scored 7/8 under the new
config — B1 failed because `referencePolicy()` only overlaid the suite's
dummy sender/target for the default example config, not for a
caller-supplied policy. Fixed in `src/boundaries.js` (overlay for any
policy); default boundaries still 8/8, `npm test` still green. The guard
itself was correct — the dummy sender simply was not allowlisted under the
new config.

## Proof B — Different target app, same code — PASS

**Changed vs submission config:** config file only. Target switched from
ReferenceApp to **SponsorRegistry** `0x6971878d08a820dcd2ac83a879752788ade4f6c5`,
function `lockedBalanceOf(address)` (selector `0x59355736`).
Config: `../reuse-proof/configs/proof-b-registry-target.json`

```bash
node src/cli.js check --tx ../reuse-proof/configs/tx-registry-view.json --config ../reuse-proof/configs/proof-b-registry-target.json
node src/cli.js check --tx ../reuse-proof/configs/tx-registry-view.json --config ../reuse-proof/configs/proof-b-registry-target.json --offline
node src/cli.js check --tx ../reuse-proof/configs/tx-registry-value.json --config ../reuse-proof/configs/proof-b-registry-target.json --offline
node src/cli.js boundaries --config ../reuse-proof/configs/proof-b-registry-target.json
```

**Result** (log: `../reuse-proof/logs/proof-b.log`, Atlantic block 34266244):
- Live simulation for the new target works: est. gas 40,031, not reverted.
- Policy ALLOWs the new target (offline check: ALLOW, no reasons).
- Online check DENYs **solely** with `WILLPAY_DECLINED` — ChallengeSponsor's
  real decision: it does not sponsor SponsorRegistry calls. With the
  willPay `from` fix this is a true sponsor refusal (for ReferenceApp the
  same call returns true), proving the guard defers to the sponsor instead
  of hardcoding one app.
- Same target with value = 1 wei: DENY `VALUE_TOO_HIGH`.
- Boundaries under the new-target config: **8/8**.

**Partial / not attempted:** a full on-chain ALLOW for a *different* target
needs a sponsor that approves that target — that is demonstrated on the
local chain in Proof C (GaslessCounter + mock sponsor). An Atlantic fork
was attempted for this and failed for environmental reasons (see
"Failed attempts" below), not because of the guard.

## Proof C — Different chain parameters (chain-agnostic) — PASS

**Changed vs submission config:** config file only, plus two contracts
deployed to a **fresh local anvil chain** (never to a public chain):
GaslessCounter `0x5fbdb2315678afecb367f032d93f642f64180aa3` and a minimal
mock sponsor `0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512`
(`../reuse-proof/contracts/src/MockSponsor.sol` — approves exactly one
target/selector with value 0, gas ≤ 200k, fee ≤ 20 gwei, argument 1–100).
Chain 31337, token `LOCAL`, different caps (100k gas, 10 gwei, 0.005 LOCAL
daily). Config: `../reuse-proof/configs/proof-c-local-31337.json`

```bash
anvil --port 8547 --host 127.0.0.1                       # chain 31337, block 0
cast send --rpc-url http://127.0.0.1:8547 --unlocked --from 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 --gas-price 1000000000 --create <counter bytecode>
forge create --rpc-url http://127.0.0.1:8547 --unlocked --from 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 --broadcast src/MockSponsor.sol:MockSponsor --constructor-args 0x5fbdb2315678afecb367f032d93f642f64180aa3 0x7cf5dab0 100
npm test
node src/cli.js check --tx ../reuse-proof/configs/tx-inc1-local.json --config ../reuse-proof/configs/proof-c-local-31337.json
node src/cli.js check --tx ../reuse-proof/configs/tx-inc0-local.json --config ../reuse-proof/configs/proof-c-local-31337.json
node src/cli.js check --tx ../reuse-proof/configs/tx-inc101-local.json --config ../reuse-proof/configs/proof-c-local-31337.json
node src/cli.js check --tx ../reuse-proof/configs/tx-inc1-stranger.json --config ../reuse-proof/configs/proof-c-local-31337.json
node src/cli.js boundaries --config ../reuse-proof/configs/proof-c-local-31337.json
```

**Result** (log: `../reuse-proof/logs/proof-c.log`; local chain 31337,
block 2; counter `count()` still 0 — only simulations ran, no state tx):
- Full test suite: **45/45** at that point (51/51 after Proof D).
- `increment(1)`: **ALLOW, willPay=true, recheck unchanged**
  (est. gas 46,298 / 55,558 buffered, cost 0.000055558 LOCAL).
- `increment(0)`: DENY (`REVERT_WOULD_CONSUME_QUOTA`, `WILLPAY_DECLINED`).
- `increment(101)`: DENY (same reasons).
- `increment(1)` from a stranger sender: DENY `SENDER_NOT_ALLOWLISTED`
  (note: the mock sponsor itself approves — it does not check senders —
  so the DENY comes from the guard's allowlist rule alone; separation of
  concerns works as designed).
- Boundaries under the chain-31337 config: **8/8**.

## Proof D — Rule extension without touching the core — PASS

**Changed:** one new file `src/rules/selector-allowlist.js`, one registration
line in `src/rules/index.js`, one name (`selectorAllowlist`) in config
`rules`. **No edits to `src/policy.js` or the engine.** The rule checks the
calldata function selector against `PG_ALLOWED_SELECTORS` (comma-separated
4-byte selectors); unset = rule disabled (passes everything); empty
calldata passes (plain transfers are the valueCap rule's business);
malformed selectors throw loudly. Config:
`../reuse-proof/configs/proof-d-selector-rule.json` (Proof C config +
the new rule).

```bash
npm test   # now includes test/rule-selector-allowlist.test.js (6 new tests)
PG_ALLOWED_SELECTORS=0x7cf5dab0 node src/cli.js check --tx ../reuse-proof/configs/tx-inc1-local.json --config ../reuse-proof/configs/proof-d-selector-rule.json
PG_ALLOWED_SELECTORS=0x7cf5dab0 node src/cli.js check --tx ../reuse-proof/configs/tx-run1-on-counter.json --config ../reuse-proof/configs/proof-d-selector-rule.json
env -u PG_ALLOWED_SELECTORS node src/cli.js check --tx ../reuse-proof/configs/tx-run1-on-counter.json --config ../reuse-proof/configs/proof-d-selector-rule.json
```

**Result** (log: `../reuse-proof/logs/proof-d.log`):
- `increment(1)` with the rule enabled: **ALLOW**.
- `run(1)`-shaped call to the counter: DENY, first reason
  `SELECTOR_NOT_ALLOWLISTED` (followed by the revert + willPay reasons —
  the unknown selector also reverts on the counter).
- Same call with the env var unset: DENY **without** the selector reason —
  proving the new rule, and only it, produces that denial.
- Suite after the change: **51/51**, boundaries 8/8. One pre-existing test
  (`config: example config loads…`) asserted the example config's rule list
  equals the registry; the example config was updated to list the new rule
  (a no-op without its env var), keeping the invariant true.

## Proof E — External consumer (SDK usability) — PASS

A separate project at `../reuse-consumer/` (own `package.json`, own
`config.json`, own ethers install) imports Track 2 as a library —
`loadConfig`, `preflightCheck`, `evaluatePolicy`, `buildPaymentContext`,
`checkWillPay` — with **zero Track 2 source copied**.

```bash
cd ../reuse-consumer && npm install && node consumer.mjs
```

**Result** (logs: `../reuse-proof/logs/proof-e-consumer.log` pre-fix,
`../reuse-proof/logs/proof-e-consumer-postfix.log` post-fix):
- Pre-fix run: live preflight **DENY, `WILLPAY_DECLINED` only**, all 7
  policy rules passing — which exposed the finding below.
- Post-fix run: live preflight **ALLOW, willPay=true** (both via
  `preflightCheck` and via direct `buildPaymentContext` + `checkWillPay`);
  est. gas 29,022 / 34,827 buffered, cost 0.00034827 PROS; offline
  `evaluatePolicy` ALLOW; stranger sender DENY `SENDER_NOT_ALLOWLISTED`.
- The Atlantic RPC timed out transiently on 3 of 6 pre-fix runs (ethers
  `TIMEOUT`); a retry landed a clean live run. The consumer exits non-zero
  when the live RPC is unreachable, so a fallback is never mistaken for a
  live pass.

**Finding (real bug, fixed):** Track 2's `checkWillPay()` simulated the
sponsor call with no eth_call `from`, so the node evaluated it as the zero
address — and sponsors decline when `ctx.sender != msg.sender` (starter
kit `docs/SPONSOR_POLICY_NOTES.md`; `QuotaGuardSponsorTemplate.sol:95`).
A read-only probe proved it: same PaymentContext, `from` = default →
`willPay=false`; `from` = ctx.sender (A) → `willPay=true`; `from` = zero
address → `false`. **Before this fix, every online check DENY'd on
willPay even for txs the sponsor would approve.** Fix: the simulation now
runs as `ctx.sender`, with a regression test
(`test/quota-adapter.test.js`). After the fix, both real sponsors approve
the same tx live (Proof A).

## Proof F — Re-validation by models — PASS (2 models)

Same prompt to every model, updated for the fix pass + proofs A–E:
`../validation/prompt-t2-fixpass.md` (683 words, no code dumps, no private
keys, public addresses only).

```bash
python3 ../custom-connectors/custom.jerouter/bin/jerouter.py chat --model grok-4.7 --max-tokens 9000 < ../validation/prompt-t2-fixpass.md
python3 ../custom-connectors/custom.jerouter/bin/jerouter.py chat --model grok-4.6 --max-tokens 9000 < ../validation/prompt-t2-fixpass.md
```

**Result** (replies: `../validation/grok-4.7-t2-fixpass.md`,
`../validation/grok-4.6-t2-fixpass.md`):

| Model | Reusability | Effectiveness | Readiness | Verdict changed? | Pick |
| --- | --- | --- | --- | --- | --- |
| grok-4.7 | **8/10** (was 5) | 9/10 (was 8) | 9/10 (was 8) | Yes — "genuinely useful… a drop-in library" | Track 2 |
| grok-4.6 | **8/10** (was 3) | 8/10 (was 8) | 9/10 (was 8) | Yes — "proven reusable as a configurable library" | Track 2 |

Both name the same remaining blocker: the simulation-vs-inclusion timing
window plus off-chain non-atomic caps (inherent, not fixable off-chain).
Both models' replies repeat a garbled test count ("51/45"); the correct
figure is **51/51** — the prompt stated the suite count, the models
mis-copied it. Other Jerouter models (deepseek, gpt-5.6/6-luna, qwen, glm)
were 503/unavailable on the evening of 9 Dec and were not re-tried here;
two answering models with identical scores were considered sufficient.

## Failed attempts (recorded honestly)

- **Atlantic fork (for Proof B, first attempt):** `anvil --fork-url
  https://atlantic.dplabs-internal.com` fails at genesis and on every
  account-touching operation (`eth_sendTransaction`, `anvil_setBalance`,
  `anvil_setCode`, even `eth_call` with a `from`). Root cause, proven with
  curl: the Atlantic RPC rejects a block number sent as a bare JSON number
  (`PARAM_VERIFY_ERROR: failed to parse block hash or number`) — and
  anvil's fork backend sends block numbers in that form when fetching
  accounts. Workaround tried: `--accounts 0` lets the fork *start*, but
  any account fetch still fails. The fork was abandoned; Proof B ran
  against the real Atlantic RPC instead, and the different-target full
  ALLOW was proven on the local chain in Proof C. This is an environment
  limitation, not a Track 2 limitation.
- **First mock-sponsor deploy:** `forge create` without `--broadcast` runs
  a dry run only — re-ran with `--broadcast` (local anvil only).
- **`cast send --create` + `--gas-price`:** the flag must come before
  `--create`, otherwise cast treats it as a constructor argument.

## Verdict table

| Proof | Claim | Result |
| --- | --- | --- |
| A | Different sponsor, config only | **PASS** — live ALLOW under TargetedSponsor and ChallengeSponsor, willPay=true |
| B | Different target, config only | **PASS** — live simulation + policy ALLOW for SponsorRegistry; sponsor correctly declines the non-sponsored call |
| C | Different chain (31337/LOCAL/mock sponsor) | **PASS** — live ALLOW with willPay=true; reverts/stranger correctly DENY |
| D | New rule without touching the core | **PASS** — 1 file + 1 registry line + 1 config name; 6 new tests; CLI-verified |
| E | Third-party library reuse | **PASS** — separate project, live ALLOW; also found + fixed the willPay `from` bug |
| F | Independent re-validation | **PASS** — reusability 8/10 (from 3–5/10), both models pick Track 2 |

**Overall verdict: Track 2 is now demonstrably reusable.** It runs
unchanged against a different sponsor, a different target, a different
chain/token, accepts a new rule without engine changes, and is imported as
a library by an independent project. The two reuse claims that remain
**unproven** are: (1) reuse on a *second real public chain* (only Atlantic
+ local anvil proven — the Atlantic RPC's block-parameter quirk blocks a
fork, and no second live chain was available); (2) reuse by an actual
*third-party developer* (only our own consumer project has imported it so
far). Both are adoption facts, not code facts, and neither blocks
submission.

> **Update (audit fix, 10 Dec 2026):** `selectorAllowlist` no longer reads `PG_ALLOWED_SELECTORS`. Set `policy.allowedSelectors` (e.g. `["0x7cf5dab0"]`) in the config file instead; an empty list disables the rule. The env-var commands above describe the original Proof D run. See AUDIT-FIXES.md.
