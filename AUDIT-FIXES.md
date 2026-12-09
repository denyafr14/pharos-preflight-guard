# Audit fixes (10 Dec 2026)

An independent audit of commit b701b5d found paths where the guard approved
a tx it could not actually verify. All are now fail-closed and covered by
`test/audit-fixes.test.js`.

| Was | Now |
| --- | --- |
| `willPay` configured but the call errors -> ALLOW | DENY `WILLPAY_UNAVAILABLE` (also on the re-check) |
| fee data unavailable, no declared price -> cost 0, caps bypassed | DENY `GAS_PRICE_UNKNOWN` (engine-level, independent of the `rules` list) |
| `estimateGas` fails, `eth_call` ok -> 100k fallback, ALLOW | DENY `ESTIMATE_UNAVAILABLE` (engine-level) |
| corrupt state file -> usage reset to 0 | `QuotaStateError`, nothing is approved until the file is fixed |
| non-atomic state write; stale in-memory copy; no UTC rollover while running | atomic temp+rename; state re-read before every read/write; day rollover on read |
| `selectorAllowlist` read `PG_ALLOWED_SELECTORS` from the environment | `policy.allowedSelectors` in the config file, validated at load; empty list = rule disabled (explicit) |
| `loadConfig({ overrides: { policy } })` silently ignored | honoured |
| no package entry point | `src/index.js`, `main` + `exports` in package.json |

## Fix pass 2 — remaining findings, same day (10 Dec 2026)

Each finding below was fixed test-first: the regression test in
`test/audit-remaining.test.js` was written and shown FAILING on the
pre-fix code, then the fix landed and the same test PASSES. Full suite
after this pass: `npm test` 76/76, `node src/cli.js boundaries` 8/8
(was 64/64 after the patch, 51/51 before it).

| Finding | Fix | Regression tests (fail → pass) |
| --- | --- | --- |
| Cost caps saw the network-price estimate (`simulation.estimatedCostWei`), while the chain reserves `gasLimit * maxFeePerGas` as encoded | `evaluatePolicy` now derives the cost the rules see as the on-chain reservation: `estimatedGas * min(effective price, policy ceiling)` — the same precedence/clamp as `encodeParams`. `simulation.estimatedCostWei` stays the network-price estimate and is no longer trusted for caps. Note: the preflight path's own simulator happened to prefer the tx-declared price, so the hole bit library/offline callers and any signer encoding up to the ceiling; the fix is in the engine so all callers are covered. | F1 (3 tests): reservation over cap DENYs `PER_SENDER_COST_CAP_EXCEEDED`; inside-cap ALLOWs; declared price over ceiling is charged at the ceiling and still DENY `GAS_PRICE_TOO_HIGH` |
| Monitor had no persisted block cursor (restart skipped downtime blocks); quota counted every tx from a watched sender, not just sponsored ones | Cursor `monitor.lastBlock` persisted in the state file (survives the UTC-day quota rollover); `pollOnce` resumes at cursor+1 (explicit `--from-block` still wins) and advances the cursor per fully-scanned block, so a mid-range failure never re-records a block. Only truly sponsored txs are recorded: type 0x53 OR `to == sponsor` (plain type-2 txs from watched senders are still reported with `sponsored: false`, not counted). | F2a: restart rescans blocks 103–105, not just latest; F2b: plain type-2 tx excluded, 0x53 + to-sponsor txs counted (55_000 gas, 5.5e14 wei) |
| Quota state had no cross-process lock (only "run one monitor per state file") | `<stateFile>.lock` via O_EXCL holding the holder pid, around every read-modify-write (`record()`, `save()`, `setLastScannedBlock()`), re-entrant per instance. Behaviour: contended lock is waited on ~2 s, then `record()` FAILS LOUDLY with `QuotaStateError` (never a silent lost update); a lock whose holder pid is dead is stolen; an empty/unparseable lock is stolen only once older than 3 s (younger = a holder still writing its pid — waited out, never stolen mid-create; the grace is deliberately longer than the 2 s wait). One process per state file remains the recommended deployment; the lock exists so a second process fails loudly instead of corrupting the accounting. | F3a: live holder → `QuotaStateError` (/locked/); F3b: dead holder → stolen, record succeeds, lock file gone; F3c: two processes × 25 records → exactly 5_000 gas / 5_000 wei (failed pre-fix: 4_500 on one run; 10/10 stable post-fix); F3d: old empty lock stolen, fresh empty lock waited out (~2 s) then loud failure |
| A custom rule could only be added by editing `src/rules/index.js` | Rule objects can now be injected via the API: `loadConfig({ overrides: { customRules: [...] } })` or `preflightCheck({ customRules: [...] })`. They are appended to the configured rules and run through the same `evaluatePolicy` path; their reasons and names appear in the verdict. Malformed rules (no `check`, no name, name colliding with a built-in) throw at load time. (`evaluatePolicy(opts.rules)` already accepted objects; this pass wires the option through the public config/preflight API.) | F4a: injected rule DENYs with `DEAD_CALLDATA`, ALLOWs without it, `RULE_NAMES` untouched; F4b: same via `preflightCheck` directly; F4c: malformed/duplicate rules throw |

Still true (documented, not fixed): the simulation-vs-inclusion window
and off-chain, non-atomic caps are inherent — a preflight that passes
can still be stale by inclusion time, and only the on-chain sponsor
(`willPay` during 0x53 validation) can refuse a tx atomically; if a
receipt fetch fails transiently, that tx is reported in `found` but its
quota is NOT counted — the cursor still advances past its block, so the
miss is permanent until an operator re-runs with an explicit
`--from-block` (stalling the cursor on receipt failures was rejected:
a persistently unavailable receipt would halt the monitor forever);
the quota lock is pid-based, so pid reuse or a lock file left by a
process killed mid-create can delay a writer by up to one 2 s wait
before a later attempt steals it; a custom rule injected via the API
runs in-process with full access to the check context, exactly like a
built-in rule — it is trusted code, not a sandbox.

What was NOT done in this pass: no on-chain broadcast, no deployment,
no use of account B, no private keys touched. The patch itself
(`preflight-guard-audit-fixes.patch`) applied cleanly with `git apply`
— no hunk needed hand-fixing.
