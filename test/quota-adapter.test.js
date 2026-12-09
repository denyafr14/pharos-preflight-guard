import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QuotaTracker, utcDateString } from '../src/quota.js';
import { loadConfig } from '../src/config.js';
import { Wallet } from 'ethers';
import {
  adapterStatus,
  buildPaymentContext,
  checkWillPay,
  decodeSponsoredTransaction,
  emptyPaymentContext,
  encodeSponsoredTx,
  isSponsoredTx,
  signSponsoredTransaction,
  TX_TYPE_SPONSORED,
  WILLPAY_SELECTOR,
  willPayCalldata,
} from '../src/sponsored/adapter.js';

// Sponsor addresses come from the documented example config — the adapter
// itself hardcodes none (see the fix-pass notes in README).
const EXAMPLE = loadConfig({ configPath: new URL('../config.example.json', import.meta.url).pathname });
const SPONSOR = EXAMPLE.sponsorAddress;
const TARGETED_SPONSOR = EXAMPLE.targetedSponsorAddress;
const SPONSOR_REGISTRY = EXAMPLE.sponsorRegistryAddress;
const CHAIN_ID = EXAMPLE.chainId;

const SENDER = '0x1111111111111111111111111111111111111111';

function tempState() {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-'));
  return { dir, file: join(dir, 'state.json') };
}

test('quota tracker records usage and reports remaining quota', () => {
  const { dir, file } = tempState();
  try {
    const t = new QuotaTracker(file);
    t.record(SENDER, 100_000n, 1_000_000_000_000_000n);
    const u = t.usageFor(SENDER);
    assert.equal(u.senderGasUsed, 100_000n);
    assert.equal(u.globalGasUsed, 100_000n);
    // Persistence: a fresh tracker on the same file sees the same usage.
    const t2 = new QuotaTracker(file);
    assert.equal(t2.usageFor(SENDER).senderGasUsed, 100_000n);
    assert.equal(t2.summary().date, utcDateString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota tracker with no state file starts at zero and does not crash', () => {
  const t = new QuotaTracker(null);
  assert.equal(t.usageFor(SENDER).senderGasUsed, 0n);
});

test('quota tracker resets on a new UTC day', () => {
  const { dir, file } = tempState();
  try {
    const t = new QuotaTracker(file);
    t.record(SENDER, 50_000n, 1n);
    // Backdate the stored state, then reload.
    t.state.date = '2000-01-01';
    t.save();
    const t2 = new QuotaTracker(file);
    assert.equal(t2.usageFor(SENDER).senderGasUsed, 0n);
    assert.equal(t2.summary().date, utcDateString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sponsored tx type is 0x53 and isSponsoredTx recognises it', () => {
  assert.equal(TX_TYPE_SPONSORED, 0x53);
  assert.equal(isSponsoredTx({ type: 0x53 }), true);
  assert.equal(isSponsoredTx({ type: '0x53' }), true);
  assert.equal(isSponsoredTx({ type: 2 }), false);
  assert.equal(isSponsoredTx(null), false);
});

test('adapter: PaymentContext has exactly the 8 real ISponsor.sol fields', () => {
  const ctx = emptyPaymentContext();
  assert.deepEqual(Object.keys(ctx), [
    'chainId',
    'sender',
    'nonce',
    'gasLimit',
    'maxFeePerGas',
    'effectivePriorityFeePerGas',
    'calls',
    'payerData',
  ]);
  assert.equal(WILLPAY_SELECTOR, '0x1e0cf379');
  // Sponsor addresses are config, not adapter constants (fix pass): the
  // example config carries the Atlantic addresses.
  assert.equal(SPONSOR, '0xfa219F1493D5ee63cEbC266327E40F0A299D431B');
  assert.equal(TARGETED_SPONSOR, '0x78e4F60a08118F57b63f063bAC296cC38a4adA66');
  assert.equal(SPONSOR_REGISTRY, '0x6971878d08a820dcd2ac83a879752788ade4f6c5');
  assert.equal(CHAIN_ID, 688689);
});

test('adapter: buildPaymentContext maps a single call + envelope fields', () => {
  const ctx = buildPaymentContext({
    chainId: 688689,
    sender: SENDER,
    nonce: 3,
    gasLimit: 100000,
    maxFeePerGas: 10000000000n,
    maxPriorityFeePerGas: 0n,
    to: '0x3333333333333333333333333333333333333333',
    value: 0,
    data: '0x',
    payerData: '0x',
  });
  assert.equal(ctx.chainId, 688689n);
  assert.equal(ctx.sender, SENDER);
  assert.equal(ctx.nonce, 3n);
  assert.equal(ctx.gasLimit, 100000n);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].to, '0x3333333333333333333333333333333333333333');
  assert.throws(() => buildPaymentContext({ chainId: CHAIN_ID, sender: 'not-an-address' }), /invalid address/i);
  assert.throws(() => buildPaymentContext({ sender: SENDER, to: SENDER }), /missing chainId/i);
});

test('adapter: willPay calldata starts with selector 0x1e0cf379', () => {
  const ctx = buildPaymentContext({ chainId: CHAIN_ID, sender: SENDER, to: SENDER, nonce: 0, gasLimit: 21000, maxFeePerGas: 1n });
  assert.equal(willPayCalldata(ctx).slice(0, 10), '0x1e0cf379');
});

test('adapter: sign + decode 0x53 round-trips and recovers the sender', () => {
  // Throwaway wallet generated in-test only; never a real account.
  const wallet = Wallet.createRandom();
  const signed = signSponsoredTransaction(wallet, {
    chainId: 688689n,
    nonce: 0n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 10000000000n,
    gasLimit: 21000n,
    to: '0x3333333333333333333333333333333333333333',
    value: 0n,
    data: '0x',
    payer: SPONSOR,
    payerData: '0x',
  });
  assert.equal(signed.raw.slice(0, 4), '0x53');
  assert.equal(signed.sender, wallet.address);
  const decoded = decodeSponsoredTransaction(signed.raw);
  assert.equal(decoded.type, '0x53');
  assert.equal(decoded.sender, wallet.address);
  assert.equal(decoded.chainId, 688689n);
  assert.equal(decoded.payer, SPONSOR);
  assert.equal(decoded.hash, signed.hash);
  // encodeSponsoredTx with a wallet signs the same way.
  const txFields = {
    chainId: 688689n,
    nonce: 0n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 10000000000n,
    gasLimit: 21000n,
    to: '0x3333333333333333333333333333333333333333',
    value: 0n,
    data: '0x',
    payer: SPONSOR,
    payerData: '0x',
  };
  const encoded = encodeSponsoredTx({ ...txFields, wallet }, null);
  assert.equal(encoded.raw, signed.raw);
  assert.throws(() => encodeSponsoredTx({ chainId: 688689n }, null), /no signer supplied/);
});

test('adapter: checkWillPay decodes the bool via eth_call (mock provider)', async () => {
  const ctx = buildPaymentContext({ chainId: CHAIN_ID, sender: SENDER, to: SENDER, nonce: 0, gasLimit: 21000, maxFeePerGas: 1n });
  const boolResult = (v) =>
    '0x' +
    (v ? '1' : '0').padStart(64, '0');
  const okProvider = { call: async ({ to, data }) => {
    assert.equal(to, SPONSOR);
    assert.equal(data.slice(0, 10), '0x1e0cf379');
    return boolResult(true);
  } };
  assert.equal(await checkWillPay(okProvider, SPONSOR, ctx), true);
  const noProvider = { call: async () => boolResult(false) };
  assert.equal(await checkWillPay(noProvider, SPONSOR, ctx), false);
  assert.equal(adapterStatus().implemented, true);
  assert.deepEqual(adapterStatus().blockedOn, []);
});

test('adapter: checkWillPay simulates the call AS the sender (regression)', async () => {
  // Sponsors decline when ctx.sender != msg.sender (starter kit
  // SPONSOR_POLICY_NOTES.md; QuotaGuardSponsorTemplate.sol line 95), and
  // during real 0x53 validation the node calls willPay as the recovered
  // sender. A simulation with no `from` is evaluated as the zero address
  // and would be declined even for a tx the sponsor would approve.
  // (Found by the reuse-proof campaign, Proof E, Dec 2026.)
  const ctx = buildPaymentContext({ chainId: CHAIN_ID, sender: SENDER, to: SENDER, nonce: 0, gasLimit: 21000, maxFeePerGas: 1n });
  const boolResult = (v) => '0x' + (v ? '1' : '0').padStart(64, '0');
  let seenFrom = null;
  const provider = { call: async ({ to, data, from }) => {
    seenFrom = from;
    assert.equal(to, SPONSOR);
    assert.equal(data.slice(0, 10), '0x1e0cf379');
    return boolResult(true);
  } };
  assert.equal(await checkWillPay(provider, SPONSOR, ctx), true);
  assert.equal(seenFrom, SENDER);
});
