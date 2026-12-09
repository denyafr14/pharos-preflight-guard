// Boundary suite — the off-chain proof that the policy engine behaves as
// the challenge requires. Each case is a named scenario with an expected
// decision; `runBoundaries()` returns pass/fail per case so both the CLI
// (`preflight-guard boundaries`) and the unit tests exercise the same list.
//
// The reference policy comes from config.example.json (the documented
// Pharos Atlantic example), NOT from numbers in this file — this module
// contains no chain-specific addresses or caps. Thresholds in the cases
// are derived from the policy passed in (e.g. "cap + 1"), so the suite
// stays meaningful if the example config's caps change.
//
// The two on-chain boundaries the submission must eventually prove
// (approved sponsored tx succeeds gasless; a reverting tx still burns
// quota) are cases B5/B6 here in off-chain form: the policy must ALLOW the
// first and DENY sponsorship of the second, while still reporting the
// cost the revert *would* have burned. The on-chain versions live in
// SUBMISSION_PROOF.md once the Quickstart + A/B/C accounts arrive.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { evaluatePolicy, loadPolicy } from './policy.js';

const SENDER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const TARGET = '0x3333333333333333333333333333333333333333';

/**
 * Reference policy for the boundary suite. Defaults to the documented
 * example config (config.example.json, loaded from the repo root); a
 * caller may pass any loaded policy instead — the cases derive their
 * thresholds from it.
 */
export function referencePolicy(policyInput) {
  // The boundary suite needs its dummy sender/target allowlisted, so
  // overlay them onto ANY policy — the documented example config or a
  // caller-supplied one (e.g. a reuse-proof config with different caps
  // and a different sponsor). Without the overlay, B1 ("approved tx is
  // ALLOWED") fails under any custom config for the wrong reason: the
  // dummy sender/target simply are not on that config's allowlists.
  // Overlaying keeps every case meaningful for any policy: B1 still
  // requires ALLOW with zero reasons, and B2/B3 still require DENY for
  // a sender/target that is NOT the overlaid dummy.
  const base = policyInput ?? loadPolicyFromExample();
  return loadPolicy({
    ...base,
    allowedSenders: [...(base.allowedSenders ?? []), SENDER],
    allowedTargets: [...(base.allowedTargets ?? []), TARGET],
  });
}

function loadPolicyFromExample() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const example = JSON.parse(readFileSync(join(root, 'config.example.json'), 'utf8'));
  return example.policy;
}

function tx(policy, overrides = {}) {
  return {
    from: SENDER,
    to: TARGET,
    valueWei: 0n,
    gasLimit: 100_000n,
    gasPriceWei: BigInt(policy.maxGasPriceWei) / 2n, // comfortably below the cap
    data: '0x',
    ...overrides,
  };
}

function sim(policy, overrides = {}) {
  const gasPrice = BigInt(policy.maxGasPriceWei) / 2n;
  return { estimatedGas: 100_000n, estimatedCostWei: 100_000n * gasPrice, reverted: false, ...overrides };
}

function usage(overrides = {}) {
  return { senderGasUsed: 0n, senderCostWeiUsed: 0n, globalGasUsed: 0n, globalCostWeiUsed: 0n, ...overrides };
}

export const BOUNDARY_CASES = [
  {
    name: 'B1 approved sponsored tx is ALLOWED',
    run: (policy) => evaluatePolicy(policy, tx(policy), sim(policy), usage()),
    expect: (r) => r.decision === 'ALLOW' && r.reasons.length === 0,
    detail: (r) => `decision=${r.decision}, est. cost ${r.estimatedCostWei} wei`,
  },
  {
    name: 'B2 non-allowlisted sender is DENIED',
    run: (policy) => evaluatePolicy(policy, tx(policy, { from: OTHER }), sim(policy), usage()),
    expect: (r) => r.decision === 'DENY' && r.reasons.includes('SENDER_NOT_ALLOWLISTED'),
    detail: (r) => `reasons=${r.reasons.join(',')}`,
  },
  {
    name: 'B3 non-allowlisted target is DENIED',
    run: (policy) => evaluatePolicy(policy, tx(policy, { to: OTHER }), sim(policy), usage()),
    expect: (r) => r.decision === 'DENY' && r.reasons.includes('TARGET_NOT_ALLOWLISTED'),
    detail: (r) => `reasons=${r.reasons.join(',')}`,
  },
  {
    name: 'B4 tx over the per-tx gas cap is DENIED',
    run: (policy) => {
      const over = BigInt(policy.maxGasPerTx) + 100_000n;
      return evaluatePolicy(policy, tx(policy, { gasLimit: over }), sim(policy, { estimatedGas: over, estimatedCostWei: over * (BigInt(policy.maxGasPriceWei) / 2n) }), usage());
    },
    expect: (r) => r.decision === 'DENY' && r.reasons.includes('GAS_LIMIT_TOO_HIGH'),
    detail: (r) => `reasons=${r.reasons.join(',')}`,
  },
  {
    name: 'B5 reverting tx is DENIED sponsorship but its would-be cost is reported (revert-cost rule)',
    run: (policy) =>
      evaluatePolicy(policy, tx(policy), sim(policy, { reverted: true, revertReason: 'execution reverted: quota test' }), usage()),
    expect: (r, policy) =>
      r.decision === 'DENY' &&
      r.reasons.includes('REVERT_WOULD_CONSUME_QUOTA') &&
      r.estimatedCostWei === 100_000n * (BigInt(policy.maxGasPriceWei) / 2n),
    detail: (r) => `reasons=${r.reasons.join(',')}, would-be cost=${r.estimatedCostWei} wei`,
  },
  {
    name: 'B6 sender at the daily cap is DENIED (quota exhaustion)',
    run: (policy) =>
      evaluatePolicy(
        policy,
        tx(policy),
        sim(policy),
        usage({ senderGasUsed: BigInt(policy.perSenderDailyGasCap) - 50_000n, senderCostWeiUsed: 0n }),
      ),
    expect: (r) => r.decision === 'DENY' && r.reasons.includes('PER_SENDER_GAS_CAP_EXCEEDED'),
    detail: (r) => `reasons=${r.reasons.join(',')}, quotaAfter sender gas=${r.quotaAfter.senderGas}`,
  },
  {
    name: 'B7 gas price over the cap is DENIED',
    run: (policy) => {
      const over = BigInt(policy.maxGasPriceWei) * 2n;
      return evaluatePolicy(policy, tx(policy, { gasPriceWei: over }), sim(policy, { estimatedCostWei: 100_000n * over }), usage());
    },
    expect: (r) => r.decision === 'DENY' && r.reasons.includes('GAS_PRICE_TOO_HIGH'),
    detail: (r) => `reasons=${r.reasons.join(',')}`,
  },
  {
    name: 'B8 global daily cap exhaustion is DENIED',
    run: (policy) =>
      evaluatePolicy(policy, tx(policy), sim(policy), usage({ globalGasUsed: BigInt(policy.globalDailyGasCap) - 50_000n })),
    expect: (r) => r.decision === 'DENY' && r.reasons.includes('GLOBAL_GAS_CAP_EXCEEDED'),
    detail: (r) => `reasons=${r.reasons.join(',')}`,
  },
];

export function runBoundaries(policyInput) {
  const policy = referencePolicy(policyInput);
  const results = BOUNDARY_CASES.map((c) => {
    let result;
    let passed = false;
    let detail = '';
    try {
      result = c.run(policy);
      passed = c.expect(result, policy);
      detail = c.detail(result, policy);
    } catch (err) {
      detail = `threw: ${err?.message ?? err}`;
    }
    return { name: c.name, passed, detail };
  });
  return {
    results,
    passed: results.filter((r) => r.passed).length,
    failed: results.filter((r) => !r.passed).length,
  };
}
