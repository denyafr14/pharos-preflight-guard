// Regression tests for the independent audit (10 Dec 2026): every path that
// used to fail OPEN must now DENY, and the quota state must not reset itself.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, preflightCheck, QuotaTracker, QuotaStateError, evaluatePolicy, loadPolicy } from '../src/index.js';

const A = '0x1111111111111111111111111111111111111111';
const T = '0x3333333333333333333333333333333333333333';
const W = '0x4444444444444444444444444444444444444444';
const POLICY = {
  allowedSenders: [A],
  allowedTargets: [T],
  maxGasPerTx: 500000,
  maxGasPriceWei: '5000000000',
  maxValueWei: '0',
  perSenderDailyGasCap: 1000000,
  perSenderDailyCostCapWei: '1000000000000000',
  globalDailyGasCap: 5000000,
  globalDailyCostCapWei: '5000000000000000',
};
const BASE = { chainId: 1, rpcUrl: 'http://x', tokenSymbol: 'X' };
const tx = { from: A, to: T, data: '0x12345678' };

const cfg = (extra = {}) => loadConfig({ overrides: { ...BASE, policy: POLICY, ...extra } });
// A healthy provider; override single methods to inject one failure.
const provider = (o = {}) => ({
  getFeeData: async () => ({ gasPrice: 1000000000n }),
  call: async () => '0x',
  estimateGas: async () => 50000n,
  getTransactionCount: async () => 0n,
  ...o,
});
const tmp = () => mkdtempSync(join(tmpdir(), 'pg-'));

test('baseline: healthy provider, no willPay -> ALLOW', async () => {
  const r = await preflightCheck({ provider: provider(), tx, config: cfg(), willPay: false });
  assert.equal(r.decision, 'ALLOW', r.reasons.join(','));
});

test('loadConfig honours overrides.policy (was silently ignored)', () => {
  assert.deepEqual(cfg().policy.allowedSenders, [A]);
});

test('willPay configured but the call errors -> DENY WILLPAY_UNAVAILABLE', async () => {
  const p = provider({ call: async (c) => { if (c.to.toLowerCase() === W) throw new Error('boom'); return '0x'; } });
  const r = await preflightCheck({ provider: p, tx, config: cfg({ willPayAddress: W }) });
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes('WILLPAY_UNAVAILABLE'));
});

test('willPay configured but provider cannot report nonce -> DENY', async () => {
  const p = provider({ getTransactionCount: undefined });
  const r = await preflightCheck({ provider: p, tx, config: cfg({ willPayAddress: W }) });
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes('WILLPAY_UNAVAILABLE'));
});

test('fee data unavailable and no declared price -> DENY GAS_PRICE_UNKNOWN (cost was 0)', async () => {
  const p = provider({ getFeeData: async () => { throw new Error('x'); } });
  const r = await preflightCheck({ provider: p, tx, config: cfg(), willPay: false });
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes('GAS_PRICE_UNKNOWN'));
});

test('estimateGas fails while eth_call succeeds -> DENY ESTIMATE_UNAVAILABLE (was 100k fallback)', async () => {
  const p = provider({ estimateGas: async () => { throw new Error('x'); } });
  const r = await preflightCheck({ provider: p, tx, config: cfg(), willPay: false });
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes('ESTIMATE_UNAVAILABLE'));
});

test('fail-closed invariants hold even when a custom rule list omits every rule', () => {
  const policy = loadPolicy(POLICY);
  const r = evaluatePolicy(policy, tx, { available: false, reverted: false }, {}, { rules: [] });
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes('ESTIMATE_UNAVAILABLE'));
  assert.ok(r.reasons.includes('GAS_PRICE_UNKNOWN'));
});

test('corrupt state file -> QuotaStateError, usage is NOT reset to zero', () => {
  const f = join(tmp(), 'state.json');
  writeFileSync(f, JSON.stringify({ date: new Date().toISOString().slice(0, 10), global: { gas: '4999999', costWei: '0' }, senders: {} }));
  assert.equal(new QuotaTracker(f).usageFor(A).globalGasUsed, 4999999n);
  writeFileSync(f, '{corrupt');
  assert.throws(() => new QuotaTracker(f), QuotaStateError);
});

test('state file with an unexpected shape -> QuotaStateError', () => {
  const f = join(tmp(), 'state.json');
  writeFileSync(f, JSON.stringify({ hello: 'world' }));
  assert.throws(() => new QuotaTracker(f), QuotaStateError);
});

test('two trackers on one file no longer overwrite each other (sequential interleave)', () => {
  const f = join(tmp(), 'state.json');
  const a = new QuotaTracker(f);
  const b = new QuotaTracker(f);
  a.record(A, 100, 100);
  b.record(A, 100, 100);
  assert.equal(new QuotaTracker(f).usageFor(A).senderGasUsed, 200n);
});

test('state writes are atomic: no temp file left behind', () => {
  const dir = tmp();
  const f = join(dir, 'state.json');
  new QuotaTracker(f).record(A, 1, 1);
  assert.deepEqual(readdirSync(dir), ['state.json']);
});

test('past-day state rolls over on read, not only at construction', () => {
  const f = join(tmp(), 'state.json');
  const t = new QuotaTracker(f);
  t.record(A, 500, 500);
  writeFileSync(f, JSON.stringify({ date: '2000-01-01', global: { gas: '9', costWei: '9' }, senders: {} }));
  assert.equal(t.usageFor(A).globalGasUsed, 0n);
});

test('allowedSelectors in policy config enables the selector rule; empty disables it', async () => {
  const withSel = cfg({ policy: { ...POLICY, allowedSelectors: ['0xa444f5e9'] }, rules: ['allowlist', 'selectorAllowlist'] });
  const r = await preflightCheck({ provider: provider(), tx, config: withSel, willPay: false });
  assert.ok(r.reasons.includes('SELECTOR_NOT_ALLOWLISTED'));
  const none = cfg({ rules: ['allowlist', 'selectorAllowlist'] });
  const r2 = await preflightCheck({ provider: provider(), tx, config: none, willPay: false });
  assert.equal(r2.decision, 'ALLOW');
});
