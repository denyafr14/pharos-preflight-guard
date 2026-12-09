// Regression tests for the remaining audit findings (10 Dec 2026).
// Rule of this file: every test below was written to FAIL on the code
// as it stood before its fix, and to PASS after it. The failure output
// for each finding was captured before the fix landed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluatePolicy, loadPolicy } from '../src/policy.js';
import { loadConfig, preflightCheck } from '../src/index.js';
import { QuotaTracker, QuotaStateError } from '../src/quota.js';
import { pollOnce } from '../src/monitor.js';

const SENDER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const TARGET = '0x3333333333333333333333333333333333333333';
const SPONSOR = '0x4444444444444444444444444444444444444444';
const GWEI = 1_000_000_000n;

function policy(overrides = {}) {
  return loadPolicy({
    allowedSenders: [SENDER],
    allowedTargets: [TARGET],
    blockedTargets: [],
    maxGasPerTx: 500_000,
    maxGasPriceWei: '20000000000', // 20 gwei ceiling
    maxValueWei: '0',
    perSenderDailyGasCap: 2_000_000,
    perSenderDailyCostCapWei: '20000000000000000',
    globalDailyGasCap: 10_000_000,
    globalDailyCostCapWei: '100000000000000000',
    ...overrides,
  });
}
const tx = (o = {}) => ({ from: SENDER, to: TARGET, valueWei: 0n, gasLimit: 100_000n, gasPriceWei: 10n * GWEI, data: '0x', ...o });
const sim = (o = {}) => ({ estimatedGas: 100_000n, estimatedCostWei: 100_000n * 10n * GWEI, gasPriceWei: 10n * GWEI, reverted: false, ...o });
const usage = (o = {}) => ({ senderGasUsed: 0n, senderCostWeiUsed: 0n, globalGasUsed: 0n, globalCostWeiUsed: 0n, ...o });

// --- Finding 1: reservation cost -----------------------------------------
// The chain reserves sizedGasLimit * maxFeePerGas-as-encoded. The cost
// caps must see THAT number, not the network-price estimate the
// simulator happened to attach to the simulation object.

test('F1: cost caps see the reservation (sizedGasLimit * encoded maxFeePerGas), not the network-price estimate', () => {
  // Cap 5e14 wei. Network-price estimate: 120_000 gas * 1 gwei = 1.2e14 < cap.
  // Tx declares 10 gwei (<= 20 gwei ceiling): reservation = 120_000 * 10 gwei
  // = 1.2e15 > cap. Must DENY.
  const p = policy({ perSenderDailyCostCapWei: '500000000000000' });
  const r = evaluatePolicy(
    p,
    tx({ gasPriceWei: 10n * GWEI }),
    sim({ sizedGasLimit: 120_000n, estimatedCostWei: 120_000n * 1n * GWEI, gasPriceWei: 1n * GWEI }),
    usage(),
  );
  assert.equal(r.decision, 'DENY', `expected DENY, got ${r.decision} (${r.reasons.join(',')})`);
  assert.ok(r.reasons.includes('PER_SENDER_COST_CAP_EXCEEDED'), r.reasons.join(','));
  assert.equal(r.estimatedCostWei, 120_000n * 10n * GWEI);
});

test('F1: a tx inside the reservation cap still ALLOWs (reservation, not estimate, is the cost)', () => {
  // Declared 2 gwei: reservation = 120_000 * 2 gwei = 2.4e14 < 5e14 cap.
  const p = policy({ perSenderDailyCostCapWei: '500000000000000' });
  const r = evaluatePolicy(
    p,
    tx({ gasPriceWei: 2n * GWEI }),
    sim({ sizedGasLimit: 120_000n, estimatedCostWei: 120_000n * 1n * GWEI, gasPriceWei: 1n * GWEI }),
    usage(),
  );
  assert.equal(r.decision, 'ALLOW', r.reasons.join(','));
  assert.equal(r.estimatedCostWei, 120_000n * 2n * GWEI);
});

test('F1: encoded fee is clamped to the ceiling — cost is sizedGasLimit * ceiling, and the price rule still fires', () => {
  // Declared 100 gwei, ceiling 20 gwei: reservation = 120_000 * 20 gwei.
  const p = policy({ perSenderDailyCostCapWei: '20000000000000000' });
  const r = evaluatePolicy(
    p,
    tx({ gasPriceWei: 100n * GWEI }),
    sim({ sizedGasLimit: 120_000n, estimatedCostWei: 120_000n * 1n * GWEI, gasPriceWei: 1n * GWEI }),
    usage(),
  );
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes('GAS_PRICE_TOO_HIGH'), r.reasons.join(','));
  assert.equal(r.estimatedCostWei, 120_000n * 20n * GWEI);
});

// --- Finding 2: monitor cursor + sponsored-only counting -----------------
// (a) The monitor must persist its last scanned block so a restart
// rescans the blocks it missed during downtime instead of jumping to
// "latest". (b) Quota must count only truly sponsored txs — type 0x53
// or to == sponsor — not every tx from a watched sender.

function fakeProvider(blockMap, receiptMap) {
  const requested = [];
  return {
    requested,
    getBlockNumber: async () => Math.max(...blockMap.keys()),
    getBlock: async (n) => {
      requested.push(n);
      const txs = blockMap.get(n);
      return txs === undefined ? null : { number: n, transactions: txs };
    },
    getTransactionReceipt: async (hash) => receiptMap.get(hash) ?? null,
  };
}

test('F2a: monitor persists its block cursor — a restart rescans missed blocks, it does not skip to latest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-'));
  const stateFile = join(dir, 'state.json');
  const tracker = new QuotaTracker(stateFile);
  const blocks = new Map([
    [100, []],
    [101, []],
    [102, []],
  ]);
  const provider = fakeProvider(blocks, new Map());
  const r1 = await pollOnce(provider, { watchedSenders: [SENDER], tracker });
  assert.equal(r1.latestBlock, 102);
  assert.equal(tracker.lastScannedBlock(), 102);

  // "Downtime": blocks 103-105 appear while the monitor is down.
  blocks.set(103, []);
  blocks.set(104, []);
  blocks.set(105, []);
  // Simulate a restart: a brand-new tracker on the same state file.
  const restarted = new QuotaTracker(stateFile);
  assert.equal(restarted.lastScannedBlock(), 102);
  provider.requested.length = 0;
  const r2 = await pollOnce(provider, { watchedSenders: [SENDER], tracker: restarted });
  assert.equal(r2.latestBlock, 105);
  assert.deepEqual(provider.requested, [103, 104, 105]);
  assert.equal(restarted.lastScannedBlock(), 105);
});

test('F2b: quota counts only truly sponsored txs — a watched sender\'s plain type-2 tx is NOT counted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-'));
  const stateFile = join(dir, 'state.json');
  const tracker = new QuotaTracker(stateFile);
  const hPlain = '0xaaaa000000000000000000000000000000000000000000000000000000000000';
  const hSponsored = '0xbbbb000000000000000000000000000000000000000000000000000000000000';
  const hToSponsor = '0xcccc000000000000000000000000000000000000000000000000000000000000';
  const blocks = new Map([
    [
      200,
      [
        { hash: hPlain, from: SENDER, to: OTHER, type: 2, gasPrice: 10n * GWEI }, // plain, NOT sponsored
        { hash: hSponsored, from: SENDER, to: TARGET, type: 83, maxFeePerGas: 10n * GWEI }, // 0x53, sponsored
        { hash: hToSponsor, from: SENDER, to: SPONSOR, type: 2, gasPrice: 10n * GWEI }, // to sponsor, sponsored
      ],
    ],
  ]);
  const receipts = new Map([
    [hPlain, { gasUsed: 21000n, status: 1 }],
    [hSponsored, { gasUsed: 30000n, status: 1 }],
    [hToSponsor, { gasUsed: 25000n, status: 1 }],
  ]);
  const provider = fakeProvider(blocks, receipts);
  const { found } = await pollOnce(provider, { sponsorAddress: SPONSOR, watchedSenders: [SENDER], tracker });
  assert.equal(found.length, 3);
  assert.deepEqual(found.map((f) => f.sponsored), [false, true, true]);
  const u = tracker.usageFor(SENDER);
  // Only the 0x53 tx (30_000 gas, 3e14 wei) and the to-sponsor tx
  // (25_000 gas, 2.5e14 wei) count. The plain 21_000-gas tx must not.
  assert.equal(u.senderGasUsed, 55000n);
  assert.equal(u.senderCostWeiUsed, 550000000000000n);
});

// --- Finding 3: quota tracker lock ----------------------------------------
// The read-modify-write in record()/save() must be guarded by a lock
// file (O_EXCL). Behaviour (documented in src/quota.js): a contended
// lock is waited on for ~2s, then record() FAILS LOUDLY with a
// QuotaStateError instead of silently losing the update. A lock whose
// holder process is dead is stale and is stolen.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const QUOTA_SRC = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src', 'quota.js');

function deadPid() {
  // A pid that belonged to a process which has already exited.
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', '']);
    child.on('exit', () => resolve(child.pid));
  });
}

function recordMany(stateFile, count) {
  // One child process recording `count` times, then exiting.
  const script = `
    import { QuotaTracker } from ${JSON.stringify(QUOTA_SRC)};
    const t = new QuotaTracker(process.argv[1]);
    for (let i = 0; i < ${count}; i++) t.record('0x1111111111111111111111111111111111111111', 100, 100);
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, stateFile], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}`))));
  });
}

test('F3a: a lock held by a live process makes record() fail loudly (no silent lost update)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-'));
  const stateFile = join(dir, 'state.json');
  const tracker = new QuotaTracker(stateFile);
  tracker.record(SENDER, 100, 100);
  // Fake a live holder: our own pid is alive for the whole test.
  writeFileSync(`${stateFile}.lock`, `${process.pid}\n`);
  assert.throws(() => tracker.record(SENDER, 100, 100), (err) => err instanceof QuotaStateError && /locked/.test(err.message));
  // The failed record lost nothing: usage is still the first 100.
  assert.equal(new QuotaTracker(stateFile).usageFor(SENDER).senderGasUsed, 100n);
});

test('F3b: a stale lock (holder process dead) is stolen and recording succeeds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-'));
  const stateFile = join(dir, 'state.json');
  const tracker = new QuotaTracker(stateFile);
  const pid = await deadPid();
  writeFileSync(`${stateFile}.lock`, `${pid}\n`);
  tracker.record(SENDER, 100, 100);
  assert.equal(new QuotaTracker(stateFile).usageFor(SENDER).senderGasUsed, 100n);
  assert.equal(existsSync(`${stateFile}.lock`), false);
});

test('F3c: two processes recording concurrently lose no update', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-'));
  const stateFile = join(dir, 'state.json');
  new QuotaTracker(stateFile); // create the file first
  await Promise.all([recordMany(stateFile, 25), recordMany(stateFile, 25)]);
  const final = new QuotaTracker(stateFile).usageFor(SENDER);
  assert.equal(final.senderGasUsed, 5000n);
  assert.equal(final.senderCostWeiUsed, 5000n);
});

test('F3d: an empty lock file is stolen only once old — a fresh one is waited out, never stolen mid-write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-'));
  const stateFile = join(dir, 'state.json');
  const tracker = new QuotaTracker(stateFile);
  // Old empty lock (mtime 1h ago): garbage from a crashed write -> stolen.
  writeFileSync(`${stateFile}.lock`, '');
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(`${stateFile}.lock`, old, old);
  tracker.record(SENDER, 100, 100);
  assert.equal(new QuotaTracker(stateFile).usageFor(SENDER).senderGasUsed, 100n);
  // Fresh empty lock (just created): a holder that has created the file
  // but not finished writing its pid. Must NOT be stolen — record waits
  // out the ~2s window and then fails loudly instead of recording on top
  // of a holder that is still mid-create.
  writeFileSync(`${stateFile}.lock`, '');
  const started = Date.now();
  assert.throws(() => tracker.record(SENDER, 100, 100), QuotaStateError);
  assert.ok(Date.now() - started >= 1500, `waited only ${Date.now() - started}ms`);
  assert.equal(new QuotaTracker(stateFile).usageFor(SENDER).senderGasUsed, 100n);
});

// --- Finding 4: custom rule injection via the API ------------------------
// A developer must be able to add a rule WITHOUT editing
// src/rules/index.js — by passing rule OBJECTS through loadConfig
// ({ overrides: { customRules } }) or preflightCheck ({ customRules }).
// Injected rules run through the same evaluatePolicy path and their
// reasons appear in the verdict.

import { RULE_NAMES } from '../src/rules/index.js';

const BASE = { chainId: 1, rpcUrl: 'http://x', tokenSymbol: 'X' };
const RAW_POLICY = {
  allowedSenders: [SENDER],
  allowedTargets: [TARGET],
  maxGasPerTx: 500000,
  maxGasPriceWei: '5000000000',
  maxValueWei: '0',
  perSenderDailyGasCap: 1000000,
  perSenderDailyCostCapWei: '1000000000000000',
  globalDailyGasCap: 5000000,
  globalDailyCostCapWei: '5000000000000000',
};
const noDeadCalldata = {
  name: 'noDeadCalldata',
  description: 'Reject calldata starting with 0xdead.',
  check: (ctx) => (typeof ctx.tx.data === 'string' && ctx.tx.data.toLowerCase().startsWith('0xdead') ? ['DEAD_CALLDATA'] : []),
};
const healthyProvider = () => ({
  getFeeData: async () => ({ gasPrice: 1000000000n }),
  call: async () => '0x',
  estimateGas: async () => 50000n,
  getTransactionCount: async () => 0n,
});
const deadTx = { from: SENDER, to: TARGET, data: '0xdeadbeef' };

test('F4a: a custom rule injected via loadConfig runs and its reason appears in the verdict', async () => {
  const plain = loadConfig({ overrides: { ...BASE, policy: RAW_POLICY } });
  const allowed = await preflightCheck({ provider: healthyProvider(), tx: deadTx, config: plain, willPay: false, recheck: false });
  assert.equal(allowed.decision, 'ALLOW', allowed.reasons.join(','));

  const withRule = loadConfig({ overrides: { ...BASE, policy: RAW_POLICY, customRules: [noDeadCalldata] } });
  const denied = await preflightCheck({ provider: healthyProvider(), tx: deadTx, config: withRule, willPay: false, recheck: false });
  assert.equal(denied.decision, 'DENY', denied.reasons.join(','));
  assert.ok(denied.reasons.includes('DEAD_CALLDATA'), denied.reasons.join(','));
  assert.ok(denied.rules.includes('noDeadCalldata'), denied.rules.join(','));
  // The registry itself is untouched: the rule was injected, not registered.
  assert.ok(!RULE_NAMES.includes('noDeadCalldata'));
});

test('F4b: a custom rule injected via preflightCheck({ customRules }) works without loadConfig', async () => {
  const config = loadConfig({ overrides: { ...BASE, policy: RAW_POLICY } });
  const denied = await preflightCheck({
    provider: healthyProvider(),
    tx: deadTx,
    config,
    customRules: [noDeadCalldata],
    willPay: false,
    recheck: false,
  });
  assert.equal(denied.decision, 'DENY');
  assert.ok(denied.reasons.includes('DEAD_CALLDATA'));
  // Same tx without the injected rule still ALLOWs.
  const allowed = await preflightCheck({ provider: healthyProvider(), tx: deadTx, config, willPay: false, recheck: false });
  assert.equal(allowed.decision, 'ALLOW');
});

test('F4c: malformed custom rules fail loudly at load time', () => {
  assert.throws(() => loadConfig({ overrides: { ...BASE, policy: RAW_POLICY, customRules: [{ name: 'x' }] } }), /check/);
  assert.throws(() => loadConfig({ overrides: { ...BASE, policy: RAW_POLICY, customRules: [{ check: () => [] }] } }), /name/);
  assert.throws(
    () => loadConfig({ overrides: { ...BASE, policy: RAW_POLICY, customRules: [{ name: 'gasCap', check: () => [] }] } }),
    /already exists/,
  );
  assert.throws(() => loadConfig({ overrides: { ...BASE, policy: RAW_POLICY, customRules: 'nope' } }), /array/);
});
