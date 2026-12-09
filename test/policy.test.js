import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePolicy, loadPolicy, REASONS } from '../src/policy.js';
import { runBoundaries, BOUNDARY_CASES } from '../src/boundaries.js';

const SENDER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const TARGET = '0x3333333333333333333333333333333333333333';
const GAS_PRICE = 10_000_000_000n;

function policy(overrides = {}) {
  return loadPolicy({
    allowedSenders: [SENDER],
    allowedTargets: [TARGET],
    blockedTargets: [],
    maxGasPerTx: 500_000,
    maxGasPriceWei: '20000000000',
    maxValueWei: '0',
    perSenderDailyGasCap: 2_000_000,
    perSenderDailyCostCapWei: '20000000000000000',
    globalDailyGasCap: 10_000_000,
    globalDailyCostCapWei: '100000000000000000',
    ...overrides,
  });
}
const tx = (o = {}) => ({ from: SENDER, to: TARGET, valueWei: 0n, gasLimit: 100_000n, gasPriceWei: GAS_PRICE, data: '0x', ...o });
const sim = (o = {}) => ({ estimatedGas: 100_000n, estimatedCostWei: 100_000n * GAS_PRICE, reverted: false, ...o });
const usage = (o = {}) => ({ senderGasUsed: 0n, senderCostWeiUsed: 0n, globalGasUsed: 0n, globalCostWeiUsed: 0n, ...o });

test('allowlisted tx within all caps is ALLOW with no reasons', () => {
  const r = evaluatePolicy(policy(), tx(), sim(), usage());
  assert.equal(r.decision, 'ALLOW');
  assert.deepEqual(r.reasons, []);
  assert.equal(r.estimatedCostWei, 100_000n * GAS_PRICE);
});

test('empty allowlist denies everyone (fail closed)', () => {
  const p = policy({ allowedSenders: [], allowedTargets: [] });
  const r = evaluatePolicy(p, tx(), sim(), usage());
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes(REASONS.SENDER_NOT_ALLOWLISTED));
  assert.ok(r.reasons.includes(REASONS.TARGET_NOT_ALLOWLISTED));
});

test('sender not on allowlist is DENY', () => {
  const r = evaluatePolicy(policy(), tx({ from: OTHER }), sim(), usage());
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes(REASONS.SENDER_NOT_ALLOWLISTED));
});

test('target not on allowlist is DENY; blocklisted target is DENY even if allowlisted', () => {
  const r1 = evaluatePolicy(policy(), tx({ to: OTHER }), sim(), usage());
  assert.ok(r1.reasons.includes(REASONS.TARGET_NOT_ALLOWLISTED));
  const r2 = evaluatePolicy(policy({ blockedTargets: [TARGET] }), tx(), sim(), usage());
  assert.ok(r2.reasons.includes(REASONS.TARGET_BLOCKLISTED));
});

test('gas limit over cap is DENY', () => {
  const r = evaluatePolicy(policy(), tx({ gasLimit: 1_000_000n }), sim({ estimatedGas: 1_000_000n }), usage());
  assert.ok(r.reasons.includes(REASONS.GAS_LIMIT_TOO_HIGH));
});

test('gas price over cap is DENY', () => {
  const r = evaluatePolicy(policy(), tx({ gasPriceWei: 100_000_000_000n }), sim(), usage());
  assert.ok(r.reasons.includes(REASONS.GAS_PRICE_TOO_HIGH));
});

test('value over cap is DENY (sponsored txs move no native value by default)', () => {
  const r = evaluatePolicy(policy(), tx({ valueWei: 1n }), sim(), usage());
  assert.ok(r.reasons.includes(REASONS.VALUE_TOO_HIGH));
});

test('per-sender daily gas cap exhaustion is DENY', () => {
  const r = evaluatePolicy(policy(), tx(), sim(), usage({ senderGasUsed: 1_950_000n }));
  assert.ok(r.reasons.includes(REASONS.PER_SENDER_GAS_CAP_EXCEEDED));
});

test('per-sender daily cost cap exhaustion is DENY even when gas cap holds', () => {
  const p = policy({ perSenderDailyCostCapWei: '500000000000000' }); // 0.0005 PHRS
  const r = evaluatePolicy(p, tx(), sim(), usage());
  assert.ok(r.reasons.includes(REASONS.PER_SENDER_COST_CAP_EXCEEDED));
});

test('global daily gas cap exhaustion is DENY', () => {
  const r = evaluatePolicy(policy(), tx(), sim(), usage({ globalGasUsed: 9_950_000n }));
  assert.ok(r.reasons.includes(REASONS.GLOBAL_GAS_CAP_EXCEEDED));
});

test('reverting tx is DENIED sponsorship but its would-be cost is still reported', () => {
  const r = evaluatePolicy(policy(), tx(), sim({ reverted: true, revertReason: 'boom' }), usage());
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes(REASONS.REVERT_WOULD_CONSUME_QUOTA));
  assert.equal(r.estimatedCostWei, 100_000n * GAS_PRICE);
  assert.equal(r.revertReason, 'boom');
});

test('missing / invalid addresses are DENY, not a crash', () => {
  const r1 = evaluatePolicy(policy(), { to: TARGET }, sim(), usage());
  assert.equal(r1.decision, 'DENY');
  const r2 = evaluatePolicy(policy(), tx({ from: 'not-an-address' }), sim(), usage());
  assert.ok(r2.reasons.some((x) => x.startsWith('INVALID_ADDRESS')));
});

test('loadPolicy rejects unknown keys and parses wei strings to bigint', () => {
  assert.throws(() => loadPolicy({ typoKey: 1 }), /Unknown policy key/);
  const p = loadPolicy({ maxGasPriceWei: '20000000000' });
  assert.equal(typeof p.maxGasPriceWei, 'bigint');
});

test('boundary suite: all cases pass', () => {
  assert.equal(BOUNDARY_CASES.length, 8);
  const { passed, failed } = runBoundaries(policy());
  assert.equal(failed, 0);
  assert.equal(passed, 8);
});
