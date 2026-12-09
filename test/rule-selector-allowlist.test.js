// Tests for the selectorAllowlist rule (reuse-proof, Proof D).
//
// The rule was added as a pure extension: one new module
// (src/rules/selector-allowlist.js), one registration line in
// src/rules/index.js, one name in config `rules`. No change to
// src/policy.js or the engine. The selector set comes from the
// PG_ALLOWED_SELECTORS env var; unset = the rule is disabled.

import test from 'node:test';
import assert from 'node:assert/strict';
import { selectorAllowlistRule } from '../src/rules/selector-allowlist.js';
import { evaluatePolicy, loadPolicy } from '../src/policy.js';
import { resolveRules } from '../src/rules/index.js';

const INCREMENT = '0x7cf5dab0';
const RUN = '0xa444f5e9';

function ctxWith(data) {
  return {
    policy: loadPolicy({
      allowedSenders: ['0x1111111111111111111111111111111111111111'],
      allowedTargets: ['0x3333333333333333333333333333333333333333'],
      maxGasPerTx: 200000,
      maxGasPriceWei: 20000000000n,
      maxValueWei: 0n,
      perSenderDailyGasCap: 2000000,
      perSenderDailyCostCapWei: 20000000000000000n,
      globalDailyGasCap: 10000000,
      globalDailyCostCapWei: 100000000000000000n,
    }),
    tx: {
      from: '0x1111111111111111111111111111111111111111',
      to: '0x3333333333333333333333333333333333333333',
      valueWei: 0n,
      gasLimit: 100000n,
      gasPriceWei: 1000000000n,
      data,
    },
    simulation: { estimatedGas: 50000n, estimatedCostWei: 50000000000000n, reverted: false },
    usage: { senderGasUsed: 0n, senderCostWeiUsed: 0n, globalGasUsed: 0n, globalCostWeiUsed: 0n },
    estimatedGas: 50000n,
    estimatedCostWei: 50000000000000n,
    effectiveGasPrice: 1000000000n,
  };
}

function withEnv(value, fn) {
  const prev = process.env.PG_ALLOWED_SELECTORS;
  try {
    if (value == null) delete process.env.PG_ALLOWED_SELECTORS;
    else process.env.PG_ALLOWED_SELECTORS = value;
    return fn();
  } finally {
    if (prev == null) delete process.env.PG_ALLOWED_SELECTORS;
    else process.env.PG_ALLOWED_SELECTORS = prev;
  }
}

test('selectorAllowlist: disabled when PG_ALLOWED_SELECTORS is unset', () => {
  withEnv(null, () => {
    assert.deepEqual(selectorAllowlistRule.check(ctxWith(`${RUN}0000000000000000000000000000000000000000000000000000000000000001`)), []);
    assert.deepEqual(selectorAllowlistRule.check(ctxWith(`${INCREMENT}0000000000000000000000000000000000000000000000000000000000000001`)), []);
  });
});

test('selectorAllowlist: allows a listed selector, denies any other', () => {
  withEnv(INCREMENT, () => {
    assert.deepEqual(
      selectorAllowlistRule.check(ctxWith(`${INCREMENT}0000000000000000000000000000000000000000000000000000000000000001`)),
      [],
    );
    assert.deepEqual(
      selectorAllowlistRule.check(ctxWith(`${RUN}0000000000000000000000000000000000000000000000000000000000000001`)),
      ['SELECTOR_NOT_ALLOWLISTED'],
    );
  });
});

test('selectorAllowlist: empty calldata passes (plain transfer is valueCap business)', () => {
  withEnv(INCREMENT, () => {
    assert.deepEqual(selectorAllowlistRule.check(ctxWith('0x')), []);
  });
});

test('selectorAllowlist: malformed selector in env fails loudly', () => {
  withEnv('0xZZZ', () => {
    assert.throws(() => selectorAllowlistRule.check(ctxWith('0x')), /invalid selector/);
  });
});

test('selectorAllowlist: registered in the rule registry by name', () => {
  const [rule] = resolveRules(['selectorAllowlist']);
  assert.equal(rule.name, 'selectorAllowlist');
});

test('selectorAllowlist: end-to-end via evaluatePolicy — DENY for run(), ALLOW for increment()', () => {
  withEnv(INCREMENT, () => {
    const policy = ctxWith('0x').policy;
    const runTx = ctxWith(`${RUN}0000000000000000000000000000000000000000000000000000000000000001`).tx;
    const incTx = ctxWith(`${INCREMENT}0000000000000000000000000000000000000000000000000000000000000001`).tx;
    const sim = { estimatedGas: 50000n, estimatedCostWei: 50000000000000n, reverted: false };
    const denied = evaluatePolicy(policy, runTx, sim, {}, { rules: ['selectorAllowlist'] });
    assert.equal(denied.decision, 'DENY');
    assert.ok(denied.reasons.includes('SELECTOR_NOT_ALLOWLISTED'));
    const allowed = evaluatePolicy(policy, incTx, sim, {}, { rules: ['selectorAllowlist'] });
    assert.equal(allowed.decision, 'ALLOW');
    assert.deepEqual(allowed.reasons, []);
  });
});
