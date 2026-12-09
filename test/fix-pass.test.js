// Fix-pass tests — one test per validation flaw fixed (see README
// "What changed in the fix pass"):
//   1. generic config layer (validated startup, no hardcoded values)
//   2. composable rules (add/remove a rule without touching the engine)
//   3. simulation-vs-submission gap (buffer, encode-time ceiling, re-check abort)
//   4. monitor lag / multi-sender drain (poll interval, quota headroom reserve)
// Plus a regression guard: src/ must contain no hardcoded sponsor
// addresses, chain IDs or challenge caps.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';
import { loadConfig, DEFAULT_ESTIMATE_BUFFER } from '../src/config.js';
import { evaluatePolicy, loadPolicy, defaultPolicy, REASONS } from '../src/policy.js';
import { RULE_NAMES } from '../src/rules/index.js';
import { simulateTx, applyEstimateBuffer, formatCost } from '../src/simulator.js';
import { headroomBreached } from '../src/quota.js';
import { warnHeadroom } from '../src/monitor.js';
import { preflightCheck, verifyBeforeSign, encodeParams } from '../src/preflight.js';
import {
  buildPaymentContext,
  encodeSponsoredTx,
  senderDigest,
  signSponsoredTransaction,
} from '../src/sponsored/adapter.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAMPLE_PATH = join(ROOT, 'config.example.json');
const EXAMPLE = loadConfig({ configPath: EXAMPLE_PATH });
const SPONSOR = EXAMPLE.sponsorAddress;
const CHAIN_ID = EXAMPLE.chainId;
const SENDER = '0x1111111111111111111111111111111111111111';
const TARGET = '0x3333333333333333333333333333333333333333';
const GAS_PRICE = 10_000_000_000n; // 10 gwei — below the example 20 gwei cap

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

function tempConfig(obj) {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-config-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(obj), 'utf8');
  return { dir, file };
}

function withCleanEnv(fn) {
  const names = ['PHAROS_CHAIN_ID', 'PHAROS_RPC_URL', 'PHAROS_TOKEN_SYMBOL', 'PHAROS_RULES', 'PHAROS_ESTIMATE_BUFFER', 'PHAROS_POLL_INTERVAL_MS', 'PHAROS_QUOTA_HEADROOM'];
  const saved = {};
  for (const n of names) {
    saved[n] = process.env[n];
    delete process.env[n];
  }
  try {
    return fn();
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
}

// --- 1. Generic config layer ---------------------------------------------

test('config: example config loads and carries every network value', () => {
  assert.equal(EXAMPLE.chainId, 688689);
  assert.equal(EXAMPLE.tokenSymbol, 'PROS');
  assert.equal(EXAMPLE.estimateBuffer, 1.2);
  assert.equal(EXAMPLE.pollIntervalMs, 15000);
  assert.equal(EXAMPLE.quotaHeadroom, 0.1);
  assert.deepEqual(EXAMPLE.rules, RULE_NAMES);
  assert.ok(EXAMPLE.sponsorAddress);
  assert.ok(EXAMPLE.policy.maxGasPerTx > 0);
});

test('config: missing chainId / rpcUrl / tokenSymbol fail at startup with a clear error', () => {
  withCleanEnv(() => {
    assert.throws(() => loadConfig(), /chainId is required/);
    const { dir, file } = tempConfig({ chainId: 1, tokenSymbol: 'TKN' });
    try {
      assert.throws(() => loadConfig({ configPath: file }), /rpcUrl is required/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const { dir: d2, file: f2 } = tempConfig({ chainId: 1, rpcUrl: 'https://example.invalid' });
    try {
      assert.throws(() => loadConfig({ configPath: f2 }), /tokenSymbol is required/);
    } finally {
      rmSync(d2, { recursive: true, force: true });
    }
  });
});

test('config: invalid sponsor address, bad buffer, bad poll interval, bad headroom all throw', () => {
  const base = { chainId: 1, rpcUrl: 'https://example.invalid', tokenSymbol: 'TKN', policy: {} };
  const cases = [
    [{ ...base, sponsorAddress: 'not-an-address' }, /sponsorAddress is not a valid address/],
    [{ ...base, estimateBuffer: 1 }, /estimateBuffer must be a number > 1/],
    [{ ...base, estimateBuffer: 0.5 }, /estimateBuffer must be a number > 1/],
    [{ ...base, pollIntervalMs: 100 }, /pollIntervalMs must be an integer >= 1000/],
    [{ ...base, quotaHeadroom: 1 }, /quotaHeadroom must be a number in \[0, 1\)/],
    [{ ...base, quotaHeadroom: -0.1 }, /quotaHeadroom must be a number in \[0, 1\)/],
    [{ ...base, rules: ['noSuchRule'] }, /Unknown rule: noSuchRule/],
    [{ ...base, typoKey: 1 }, /unknown config key: typoKey/],
  ];
  for (const [obj, pattern] of cases) {
    const { dir, file } = tempConfig(obj);
    try {
      assert.throws(() => loadConfig({ configPath: file }), pattern);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('config: policy values are validated (bad address, negative cap, unknown key)', () => {
  assert.throws(() => loadPolicy({ allowedSenders: ['0xbad'] }), /invalid address/);
  assert.throws(() => loadPolicy({ maxGasPerTx: -1 }), /non-negative integer/);
  assert.throws(() => loadPolicy({ maxGasPriceWei: 'not-a-number' }), /non-negative integer/);
  assert.throws(() => loadPolicy({ typoKey: 1 }), /Unknown policy key/);
});

test('config: env vars override the file, and defaults are fail-closed', () => {
  withCleanEnv(() => {
    process.env.PHAROS_CHAIN_ID = '42';
    process.env.PHAROS_RPC_URL = 'https://env.example.invalid';
    process.env.PHAROS_TOKEN_SYMBOL = 'ENV';
    const cfg = loadConfig({ configPath: EXAMPLE_PATH });
    assert.equal(cfg.chainId, 42);
    assert.equal(cfg.rpcUrl, 'https://env.example.invalid');
    assert.equal(cfg.tokenSymbol, 'ENV');
    // A policy with nothing configured approves nothing.
    const empty = defaultPolicy();
    const r = evaluatePolicy(empty, tx(), sim(), usage());
    assert.equal(r.decision, 'DENY');
    assert.ok(r.reasons.includes(REASONS.SENDER_NOT_ALLOWLISTED));
  });
});

// --- 2. Rule composition --------------------------------------------------

test('rules: disabling a rule changes the decision; unknown rules throw', () => {
  const over = tx({ gasLimit: 600_000n });
  const overSim = sim({ estimatedGas: 600_000n, estimatedCostWei: 600_000n * GAS_PRICE });
  assert.ok(evaluatePolicy(policy(), over, overSim, usage()).reasons.includes('GAS_LIMIT_TOO_HIGH'));
  // Same tx, gasCap rule removed: the gas ceiling no longer applies.
  const allowed = evaluatePolicy(policy(), over, overSim, usage(), { rules: ['allowlist', 'gasPriceCap', 'valueCap', 'dailyQuotaGas', 'dailyQuotaCost', 'revertCost'] });
  assert.ok(!allowed.reasons.includes('GAS_LIMIT_TOO_HIGH'));
  assert.equal(allowed.decision, 'ALLOW');
  assert.throws(() => evaluatePolicy(policy(), tx(), sim(), usage(), { rules: ['nope'] }), /Unknown rule: nope/);
});

test('rules: a custom rule plugs in without touching the engine', () => {
  const noZeroData = {
    name: 'noZeroData',
    description: 'Reject empty calldata.',
    check: (ctx) => (ctx.tx.data === '0x' ? ['EMPTY_DATA'] : []),
  };
  const r1 = evaluatePolicy(policy(), tx(), sim(), usage(), { rules: [...RULE_NAMES.map((n) => n), noZeroData] });
  assert.ok(r1.reasons.includes('EMPTY_DATA'));
  assert.ok(r1.rules.includes('noZeroData'));
  const r2 = evaluatePolicy(policy(), tx({ data: '0x1234' }), sim(), usage(), { rules: [noZeroData] });
  assert.equal(r2.decision, 'ALLOW');
});

test('rules: gas-cap rule also catches a buffered estimate over the cap', () => {
  // Declared gasLimit is small, but the buffered estimate alone breaches the cap.
  const r = evaluatePolicy(policy(), tx({ gasLimit: 100_000n }), sim({ estimatedGas: 600_000n, sizedGasLimit: 720_000n }), usage());
  assert.ok(r.reasons.includes('GAS_LIMIT_TOO_HIGH'));
});

// --- 3. Simulation-vs-submission gap --------------------------------------

test('simulator: estimate buffer sizes gasLimit (default 1.20x, exact ceil)', () => {
  assert.equal(DEFAULT_ESTIMATE_BUFFER, 1.2);
  assert.equal(applyEstimateBuffer(100_000n, 1.2), 120_000n);
  assert.equal(applyEstimateBuffer(1n, 1.2), 2n); // ceil, not floor
  assert.throws(() => applyEstimateBuffer(100_000n, 1), /estimateBuffer must be > 1/);
});

test('simulator: sizedGasLimit and worst-case cost are reported', async () => {
  const provider = {
    getFeeData: async () => ({ gasPrice: GAS_PRICE }),
    call: async () => '0x',
    estimateGas: async () => 100_000n,
  };
  const s = await simulateTx(provider, tx(), { estimateBuffer: 1.2 });
  assert.equal(s.estimatedGas, 100_000n);
  assert.equal(s.sizedGasLimit, 120_000n);
  assert.equal(s.estimatedCostWei, 120_000n * GAS_PRICE);
  assert.equal(s.available, true);
  assert.equal(formatCost(1_000_000_000_000_000_000n, 'PROS'), '1.0 PROS');
});

test('preflight: stable simulation passes the re-check and reports encode params', async () => {
  const provider = scriptedProvider([{}, {}]);
  const config = { ...EXAMPLE, quotaHeadroom: 0 };
  const r = await preflightCheck({ provider, tx: tx({ from: EXAMPLE.policy.allowedSenders[0] }), config, recheck: true });
  assert.equal(r.decision, 'ALLOW');
  assert.equal(r.rechecked, true);
  assert.equal(r.recheckChanged, false);
  assert.equal(r.encode.gasLimit, 120_000n);
  assert.equal(r.encode.maxFeePerGas, GAS_PRICE);
  assert.equal(r.encode.ceiling, 20_000_000_000n);
  assert.equal(r.willPay.checked, true);
  assert.equal(r.willPay.ok, true);
});

test('preflight: gas-price movement between check and re-check aborts', async () => {
  // No gas price pinned in the tx: the network fee data drives the price,
  // so a 10 → 30 gwei move between the two simulations must abort.
  const provider = scriptedProvider([{ gasPrice: GAS_PRICE }, { gasPrice: 30_000_000_000n }]);
  const config = { ...EXAMPLE, quotaHeadroom: 0 };
  const r = await preflightCheck({ provider, tx: tx({ from: EXAMPLE.policy.allowedSenders[0], gasPriceWei: null }), config, recheck: true });
  assert.equal(r.decision, 'DENY');
  assert.equal(r.rechecked, true);
  assert.equal(r.recheckChanged, true);
  assert.ok(r.reasons.includes(REASONS.RECHECK_CHANGED));
  assert.ok(r.reasons.includes('GAS_PRICE_TOO_HIGH'));
});

test('preflight: a revert appearing on re-check aborts, and willPay decline denies', async () => {
  const reverting = scriptedProvider([{ call: 'ok' }, { call: 'revert' }]);
  const config = { ...EXAMPLE, quotaHeadroom: 0 };
  const r = await preflightCheck({ provider: reverting, tx: tx({ from: EXAMPLE.policy.allowedSenders[0] }), config, recheck: true });
  assert.equal(r.decision, 'DENY');
  assert.ok(r.reasons.includes(REASONS.RECHECK_CHANGED));
  assert.ok(r.reasons.includes('REVERT_WOULD_CONSUME_QUOTA'));

  const declining = scriptedProvider([{ willPay: false }]);
  const r2 = await preflightCheck({ provider: declining, tx: tx({ from: EXAMPLE.policy.allowedSenders[0] }), config, recheck: false });
  assert.equal(r2.decision, 'DENY');
  assert.ok(r2.reasons.includes(REASONS.WILLPAY_DECLINED));
});

test('preflight: verifyBeforeSign only signs on a stable ALLOW, never on a changed check', async () => {
  const config = { ...EXAMPLE, quotaHeadroom: 0 };
  const goodTx = tx({ from: EXAMPLE.policy.allowedSenders[0] });
  let signed = null;
  const ok = await verifyBeforeSign({
    provider: scriptedProvider([{}, {}]),
    tx: goodTx,
    config,
    sign: (sized) => { signed = sized; return { signed: true }; },
  });
  assert.equal(ok.signed, true);
  assert.equal(signed.gasLimit, 120_000n);
  assert.equal(signed.maxFeePerGas, GAS_PRICE);

  let called = false;
  await assert.rejects(
    verifyBeforeSign({
      provider: scriptedProvider([{ call: 'ok' }, { call: 'revert' }]),
      tx: goodTx,
      config,
      sign: () => { called = true; },
    }),
    /refusing to sign/,
  );
  assert.equal(called, false);
});

test('preflight: encode params clamp maxFeePerGas to the ceiling', () => {
  const enc = encodeParams(policy(), tx({ gasPriceWei: 30_000_000_000n }), sim());
  assert.equal(enc.maxFeePerGas, 20_000_000_000n);
  assert.equal(enc.ceiling, 20_000_000_000n);
});

test('adapter: encode-time maxFeePerGas ceiling throws instead of signing', () => {
  const wallet = Wallet.createRandom();
  const base = {
    chainId: BigInt(CHAIN_ID),
    nonce: 0n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 30_000_000_000n,
    gasLimit: 21000n,
    to: TARGET,
    value: 0n,
    data: '0x',
    payer: SPONSOR,
    payerData: '0x',
  };
  assert.throws(
    () => signSponsoredTransaction(wallet, base, { maxFeePerGasCap: 20_000_000_000n }),
    /exceeds the configured ceiling/,
  );
  // At the ceiling it signs fine.
  const signed = signSponsoredTransaction(wallet, { ...base, maxFeePerGas: 20_000_000_000n }, { maxFeePerGasCap: 20_000_000_000n });
  assert.equal(signed.raw.slice(0, 4), '0x53');
  // Pre-signed path enforces the ceiling too.
  const digest = senderDigest(base, new Uint8Array());
  const sig = wallet.signingKey.sign(digest);
  assert.throws(
    () => encodeSponsoredTx({ ...base, r: sig.r, s: sig.s, yParity: sig.yParity }, null, { maxFeePerGasCap: 20_000_000_000n }),
    /exceeds the configured ceiling/,
  );
  const encoded = encodeSponsoredTx({ ...base, maxFeePerGas: 20_000_000_000n, r: sig.r, s: sig.s, yParity: sig.yParity }, null, { maxFeePerGasCap: 20_000_000_000n });
  assert.equal(encoded.raw.slice(0, 4), '0x53');
});

test('adapter: buildPaymentContext requires chainId (no hardcoded chain)', () => {
  assert.throws(() => buildPaymentContext({ sender: SENDER, to: TARGET }), /missing chainId/i);
  const ctx = buildPaymentContext({ chainId: CHAIN_ID, sender: SENDER, to: TARGET, nonce: 0, gasLimit: 21000, maxFeePerGas: 1n });
  assert.equal(ctx.chainId, BigInt(CHAIN_ID));
});

// --- 4. Monitor lag / multi-sender drain -----------------------------------

test('quota: headroom reserve denies a tx that would eat into the reserve', () => {
  const p = policy();
  const nearCap = usage({ senderGasUsed: 1_750_000n }); // 87.5% of the 2M cap
  // No headroom: 1.75M + 100k = 1.85M < 2M → ALLOW.
  assert.equal(evaluatePolicy(p, tx(), sim(), nearCap, { quotaHeadroom: 0 }).decision, 'ALLOW');
  // 10% headroom: effective cap 1.8M, 1.85M > 1.8M → DENY.
  const denied = evaluatePolicy(p, tx(), sim(), nearCap, { quotaHeadroom: 0.1 });
  assert.equal(denied.decision, 'DENY');
  assert.ok(denied.reasons.includes('PER_SENDER_GAS_CAP_EXCEEDED'));
});

test('quota: headroomBreached flags usage at/over the reserve threshold', () => {
  const p = policy();
  assert.deepEqual(headroomBreached(p, usage({ senderGasUsed: 1_799_999n }), 0.1), []);
  const hit = headroomBreached(p, usage({ senderGasUsed: 1_800_000n }), 0.1);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].scope, 'senderGas');
  assert.equal(hit[0].remaining, '200000');
  assert.deepEqual(headroomBreached(p, usage({ senderGasUsed: 1_900_000n }), 0), []);
});

test('monitor: warnHeadroom logs a breach per watched sender', () => {
  const lines = [];
  const tracker = { usageFor: () => usage({ senderGasUsed: 1_900_000n }) };
  const found = warnHeadroom({
    policy: policy(),
    quotaHeadroom: 0.1,
    tracker,
    watchedSenders: [SENDER],
    log: (l) => lines.push(l),
  });
  assert.equal(found.length, 1);
  assert.match(lines[0], /WARNING quota headroom breached/);
  assert.match(lines[0], /senderGas/);
});

// --- Regression guard: no hardcoded network values in src/ -----------------

test('src contains no hardcoded sponsor addresses, chain IDs or challenge caps', () => {
  const forbidden = [
    '0x0873e89858d3b08da1b7bd63a8846a12ffdb1356', // FaucetSponsor
    '0x78e4f60a08118f57b63f063bac296cc38a4ada66', // TargetedSponsor
    '0xfa219f1493d5ee63cebc266327e40f0a299d431b', // ChallengeSponsor
    '0x6971878d08a820dcd2ac83a879752788ade4f6c5', // SponsorRegistry
    '0x8c8bd92385a2945b1c9dc3e6e33b4b24e09c0983', // ReferenceApp
    '0xae77195837d60192270e714bd8642df93678b4d7', // account A
    '0x6d6fdb7bae7c24f997728130093f6c97fbb0f847', // account B
    '0xfbe301316e4a87647f5b0d538cc385a62e118c57', // account C
    '688689', // chain ID
    '20000000000', // 20 gwei gas-price cap
    '20000000000000000', // 0.02 PROS per-sender cost cap
    '100000000000000000', // 0.1 PROS global cost cap
    '500_000', '500000', // per-tx gas cap
  ];
  const files = [];
  (function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  })(join(ROOT, 'src'));
  assert.ok(files.length > 0, 'expected src files to scan');
  const hits = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8').toLowerCase();
    for (const needle of forbidden) {
      if (text.includes(needle)) hits.push(`${file}: ${needle}`);
    }
  }
  assert.deepEqual(hits, []);
});

// --- helpers ---------------------------------------------------------------

/**
 * Scripted mock provider. Each simulateTx round-trip consumes one script
 * entry (in order); a single entry repeats. `call: 'revert'` makes the
 * eth_call revert; `willPay: false` makes the willPay eth_call decline.
 */
function scriptedProvider(scripts) {
  let i = 0;
  const current = () => scripts[Math.min(i, scripts.length - 1)];
  return {
    getFeeData: async () => ({ gasPrice: current().gasPrice ?? GAS_PRICE }),
    call: async ({ to }) => {
      if (to.toLowerCase() === SPONSOR.toLowerCase()) {
        return '0x' + (current().willPay === false ? '0' : '1').padStart(64, '0');
      }
      if (current().call === 'revert') throw new Error('execution reverted: ZeroInput()');
      return '0x';
    },
    estimateGas: async () => {
      const est = current().estimateGas ?? 100_000n;
      i += 1;
      return est;
    },
    getTransactionCount: async () => 0,
  };
}
