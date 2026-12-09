// Sponsored-transaction adapter — IMPLEMENTED from the official challenge
// starter kit (code-tsao/pharos-sponsored-tx-challenge-starter-kit,
// HEAD efd46fd, Atlantic baseline v0.19.0), read and adapted 9 Dec 2026
// with the user's explicit go ("Tetap lanjut pakai starter kit").
//
// Source of truth for the spec:
//   - tracks/01-policy-contract/contracts/ISponsor.sol  (8-field PaymentContext,
//     willPay selector 0x1e0cf379)
//   - lib/sponsored_tx.js  (0x53 RLP / EIP-2718 encoder + decoder)
//   - abi/contracts.json   (willPay + sponsor/registry view ABIs)
//   - config.atlantic.json (sponsor / registry addresses, gas defaults)
//
// What the starter kit establishes (README "Pinned Protocol Rules"):
//   - willPay commits DURING 0x53 validation, before the target call runs.
//     If willPay returns true and the target later reverts, quota still
//     decrements and the Payer still pays gasUsed.
//   - Quota is reserved upfront on gasLimit * maxFeePerGas; SponsorRegistry
//     settles actual gasUsed * effectiveGasPrice at block end. Gas sizing
//     default is ceil(eth_estimateGas * 1.20).
//   - Fee proof must come from the receipt (type 0x53, gasUsed x
//     effectiveGasPrice, sender balance delta, decoded Payer logs) — NOT
//     from shared SponsorRegistry / Vault balance deltas.
//
// This adapter only SIGNS and ENCODES offline and CALLS willPay via
// eth_call (a simulation — it does not commit quota on-chain). It never
// broadcasts and never holds a private key: the caller supplies the
// signer wallet. No private key is ever read from disk here.

import { ethers } from 'ethers';

export const TX_TYPE_SPONSORED = 0x53;
export const PAYMENT_CONTEXT_FIELD_COUNT = 8;
export const WILLPAY_SIGNATURE =
  'willPay((uint256,address,uint64,uint64,uint256,uint256,(address,uint256,bytes)[],bytes))';
export const WILLPAY_SELECTOR = '0x1e0cf379';

// Sponsor / registry addresses are NOT hardcoded here: they come from the
// operator's config (config.json / env vars — see src/config.js and
// config.example.json). The adapter takes them as arguments wherever they
// are needed (checkWillPay's willPayAddress, signSponsoredTransaction's
// payer), so the same code works on any network / sponsor set.

const WILLPAY_ABI = [
  'function willPay((uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 effectivePriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData) ctx) returns (bool)',
];
const willPayIface = new ethers.Interface(WILLPAY_ABI);

// Kept for backward compatibility: earlier versions of this file threw it
// for everything, because the spec was unknown. It is no longer thrown by
// buildPaymentContext / encodeSponsoredTx / checkWillPay.
export class SponsoredTxNotImplemented extends Error {
  constructor(what) {
    super(`Sponsored-tx adapter not implemented: ${what}.`);
    this.name = 'SponsoredTxNotImplemented';
    this.missing = what;
  }
}

/**
 * A PaymentContext with the real 8 fields from ISponsor.sol, in order:
 *   1 chainId (uint256)            5 maxFeePerGas (uint256)
 *   2 sender (address)             6 effectivePriorityFeePerGas (uint256)
 *   3 nonce (uint64)               7 calls (Call[]: to, value, data)
 *   4 gasLimit (uint64)            8 payerData (bytes)
 * Legacy 7-field PaymentContext definitions are obsolete on Atlantic.
 */
export function emptyPaymentContext() {
  return {
    chainId: 0n,
    sender: ethers.ZeroAddress,
    nonce: 0n,
    gasLimit: 0n,
    maxFeePerGas: 0n,
    effectivePriorityFeePerGas: 0n,
    calls: [],
    payerData: '0x',
  };
}

function toBig(value, name) {
  if (value == null) throw new Error(`buildPaymentContext: missing ${name}`);
  try {
    return BigInt(value);
  } catch {
    throw new Error(`buildPaymentContext: ${name} is not an integer: ${value}`);
  }
}

/**
 * Build a PaymentContext from named inputs. Accepts either a single call
 * ({to, value, data}) or an explicit calls array, plus the envelope fields.
 * maxPriorityFeePerGas is accepted as an alias for
 * effectivePriorityFeePerGas.
 */
export function buildPaymentContext(input = {}) {
  const calls = input.calls
    ? input.calls.map((c) => ({
        to: ethers.getAddress(c.to),
        value: toBig(c.value ?? 0n, 'calls[].value'),
        data: ethers.hexlify(c.data ?? '0x'),
      }))
    : [
        {
          to: ethers.getAddress(input.to),
          value: toBig(input.value ?? input.valueWei ?? 0n, 'value'),
          data: ethers.hexlify(input.data ?? '0x'),
        },
      ];
  return {
    chainId: toBig(input.chainId, 'chainId'),
    sender: ethers.getAddress(input.sender ?? input.from),
    nonce: toBig(input.nonce ?? 0n, 'nonce'),
    gasLimit: toBig(input.gasLimit ?? input.gas ?? 0n, 'gasLimit'),
    maxFeePerGas: toBig(input.maxFeePerGas ?? input.gasPriceWei ?? 0n, 'maxFeePerGas'),
    effectivePriorityFeePerGas: toBig(
      input.effectivePriorityFeePerGas ?? input.maxPriorityFeePerGas ?? 0n,
      'effectivePriorityFeePerGas',
    ),
    calls,
    payerData: ethers.hexlify(input.payerData ?? '0x'),
  };
}

/** Encode a PaymentContext as the single tuple argument of willPay(). */
export function paymentContextTuple(ctx) {
  return [
    ctx.chainId,
    ctx.sender,
    ctx.nonce,
    ctx.gasLimit,
    ctx.maxFeePerGas,
    ctx.effectivePriorityFeePerGas,
    ctx.calls.map((c) => [c.to, c.value, c.data]),
    ctx.payerData,
  ];
}

/** Calldata for willPay(ctx) — selector 0x1e0cf379 + ABI-encoded tuple. */
export function willPayCalldata(paymentContext) {
  return willPayIface.encodeFunctionData('willPay', [paymentContextTuple(paymentContext)]);
}

/** True for a type-0x53 transaction object. */
export function isSponsoredTx(tx) {
  if (!tx || typeof tx !== 'object') return false;
  const type = tx.type;
  return type === TX_TYPE_SPONSORED || type === '0x53' || type === 83;
}

// --- 0x53 RLP encoding (adapted from starter kit lib/sponsored_tx.js) ---

function rlpUint(value) {
  const n = BigInt(value);
  if (n < 0n) throw new Error(`Negative value cannot be RLP-encoded: ${value}`);
  if (n === 0n) return '0x';
  let hex = n.toString(16);
  if (hex.length % 2 !== 0) hex = '0' + hex;
  return '0x' + hex;
}

// Envelope r/s are RLP integers, not fixed 32-byte arrays: strip leading
// 0x00 bytes, or ~1 in 128 signatures is rejected by the node.
function rlpSignatureScalar(hex32) {
  return rlpUint(BigInt(hex32));
}

function rlpAddress(address) {
  if (address == null || address === '') return '0x';
  return ethers.getAddress(address).toLowerCase();
}

function rlpAccessList(accessList) {
  return (accessList || []).map(({ address, storageKeys }) => [
    rlpAddress(address),
    (storageKeys || []).map((key) => ethers.hexlify(ethers.zeroPadValue(key, 32))),
  ]);
}

// 0x53 envelope field order (signing digest AND signed envelope):
// [chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to,
//  value, data, accessList, payer, payerData, yParity, r, s]
export function senderDigest(tx, payerDataBytes) {
  const payload = ethers.encodeRlp([
    rlpUint(tx.chainId),
    rlpUint(tx.nonce),
    rlpUint(tx.maxPriorityFeePerGas),
    rlpUint(tx.maxFeePerGas),
    rlpUint(tx.gasLimit),
    rlpAddress(tx.to),
    rlpUint(tx.value ?? 0n),
    ethers.hexlify(tx.data || '0x'),
    rlpAccessList(tx.accessList),
    rlpAddress(tx.payer),
    ethers.hexlify(payerDataBytes),
  ]);
  return ethers.keccak256(ethers.concat([new Uint8Array([TX_TYPE_SPONSORED]), payload]));
}

/**
 * Offline-sign a type 0x53 sponsored tx. Only the sender signs; payer
 * authorisation runs on-chain via ISponsor.willPay. The signer wallet is
 * supplied by the caller — this module never reads a key from disk.
 *
 * @param {object} opts  { maxFeePerGasCap?: bigint } — when given, the
 *   maxFeePerGas ceiling from config is enforced AT ENCODE TIME: a tx
 *   whose maxFeePerGas exceeds the cap throws instead of being signed.
 *   This is the last line of defence against gas-price movement between
 *   the preflight check and signing (see src/preflight.js).
 */
export function signSponsoredTransaction(senderWallet, tx, opts = {}) {
  if (!tx.payer) throw new Error('Contract payer address is required');
  if (
    opts.maxFeePerGasCap != null &&
    tx.maxFeePerGas != null &&
    BigInt(tx.maxFeePerGas) > BigInt(opts.maxFeePerGasCap)
  ) {
    throw new Error(
      `maxFeePerGas ${tx.maxFeePerGas} exceeds the configured ceiling ${opts.maxFeePerGasCap} ` +
        `(gas price moved after the preflight check — re-run the check instead of signing)`,
    );
  }
  if (!tx.payer) throw new Error('Contract payer address is required');
  const filled = {
    ...tx,
    value: tx.value ?? 0n,
    data: tx.data ?? '0x',
    accessList: tx.accessList ?? [],
    payerData: tx.payerData ?? '0x',
  };
  const payer = ethers.getAddress(filled.payer);
  if (payer === ethers.ZeroAddress) throw new Error('payer must not be the zero address');
  const payerData = ethers.getBytes(filled.payerData);
  const digest = senderDigest(filled, payerData);
  const sig = ethers.Signature.from(senderWallet.signingKey.sign(digest));
  const rawBytes = ethers.concat([
    new Uint8Array([TX_TYPE_SPONSORED]),
    ethers.encodeRlp([
      rlpUint(filled.chainId),
      rlpUint(filled.nonce),
      rlpUint(filled.maxPriorityFeePerGas),
      rlpUint(filled.maxFeePerGas),
      rlpUint(filled.gasLimit),
      rlpAddress(filled.to),
      rlpUint(filled.value),
      ethers.hexlify(filled.data),
      rlpAccessList(filled.accessList),
      rlpAddress(payer),
      ethers.hexlify(payerData),
      rlpUint(sig.yParity),
      rlpSignatureScalar(sig.r),
      rlpSignatureScalar(sig.s),
    ]),
  ]);
  return {
    raw: ethers.hexlify(rawBytes),
    hash: ethers.keccak256(rawBytes),
    sender: senderWallet.address,
    payer,
    payerData: ethers.hexlify(payerData),
  };
}

/**
 * Encode a type-0x53 sponsored transaction.
 * - With tx.wallet (an ethers signer): signs and returns {raw, hash, sender, payer, payerData}.
 * - With tx.r / tx.s / tx.yParity already present: encodes the signed
 *   envelope without signing (offline verification path).
 * - Otherwise throws: signing needs a signer, and this module will not
 *   invent or load one.
 * @param {object} opts  forwarded to signSponsoredTransaction — notably
 *   { maxFeePerGasCap } for the encode-time gas-price ceiling.
 */
export function encodeSponsoredTx(tx, _paymentContext, opts = {}) {
  if (!tx || typeof tx !== 'object') throw new Error('encodeSponsoredTx: tx is required');
  if (tx.wallet || tx.signer) return signSponsoredTransaction(tx.wallet ?? tx.signer, tx, opts);
  if (tx.r != null && tx.s != null && tx.yParity != null) {
    if (opts.maxFeePerGasCap != null && tx.maxFeePerGas != null && BigInt(tx.maxFeePerGas) > BigInt(opts.maxFeePerGasCap)) {
      throw new Error(
        `maxFeePerGas ${tx.maxFeePerGas} exceeds the configured ceiling ${opts.maxFeePerGasCap} ` +
          `(gas price moved after the preflight check — re-run the check instead of signing)`,
      );
    }
    const filled = { ...tx, value: tx.value ?? 0n, data: tx.data ?? '0x', accessList: tx.accessList ?? [], payerData: tx.payerData ?? '0x' };
    const rawBytes = ethers.concat([
      new Uint8Array([TX_TYPE_SPONSORED]),
      ethers.encodeRlp([
        rlpUint(filled.chainId),
        rlpUint(filled.nonce),
        rlpUint(filled.maxPriorityFeePerGas),
        rlpUint(filled.maxFeePerGas),
        rlpUint(filled.gasLimit),
        rlpAddress(filled.to),
        rlpUint(filled.value),
        ethers.hexlify(filled.data),
        rlpAccessList(filled.accessList),
        rlpAddress(filled.payer),
        ethers.hexlify(filled.payerData),
        rlpUint(filled.yParity),
        rlpSignatureScalar(filled.r),
        rlpSignatureScalar(filled.s),
      ]),
    ]);
    return { raw: ethers.hexlify(rawBytes), hash: ethers.keccak256(rawBytes), sender: filled.from ?? null, payer: ethers.getAddress(filled.payer) };
  }
  throw new Error(
    'encodeSponsoredTx: no signer supplied — pass tx.wallet (an ethers signer) or a pre-signed tx (r/s/yParity). ' +
      'This module never loads a private key.',
  );
}

/** Decode a signed raw 0x53 hex envelope and recover the sender. */
export function decodeSponsoredTransaction(rawHex) {
  const bytes = ethers.getBytes(rawHex);
  if (bytes.length < 2 || bytes[0] !== TX_TYPE_SPONSORED) {
    throw new Error(`Expected type 0x53 prefix, got 0x${bytes[0]?.toString(16) ?? 'empty'}`);
  }
  const fields = ethers.decodeRlp(ethers.hexlify(bytes.slice(1)));
  if (!Array.isArray(fields) || fields.length !== 14) {
    throw new Error(`Expected 14 RLP fields in 0x53 envelope, got ${fields?.length}`);
  }
  const toBig = (hex) => (hex === '0x' ? 0n : BigInt(hex));
  const preimage = ethers.keccak256(ethers.concat([new Uint8Array([TX_TYPE_SPONSORED]), ethers.encodeRlp(fields.slice(0, 11))]));
  const yParity = Number(toBig(fields[11]));
  const r = ethers.zeroPadValue(fields[12] === '0x' ? '0x00' : fields[12], 32);
  const s = ethers.zeroPadValue(fields[13] === '0x' ? '0x00' : fields[13], 32);
  const sender = ethers.recoverAddress(preimage, { r, s, yParity });
  return {
    type: '0x53',
    hash: ethers.keccak256(bytes),
    chainId: toBig(fields[0]),
    nonce: toBig(fields[1]),
    maxPriorityFeePerGas: toBig(fields[2]),
    maxFeePerGas: toBig(fields[3]),
    gasLimit: toBig(fields[4]),
    to: fields[5] === '0x' ? null : ethers.getAddress(fields[5]),
    value: toBig(fields[6]),
    data: fields[7],
    accessList: fields[8],
    payer: ethers.getAddress(fields[9]),
    payerData: fields[10],
    sender,
    upfrontMaxCostWei: toBig(fields[4]) * toBig(fields[3]),
  };
}

/**
 * Ask a willPay policy contract whether it will sponsor a transaction.
 * This is an eth_call simulation: it reports what willPay WOULD return.
 * On-chain, willPay runs during 0x53 validation and its stateful quota
 * writes commit even if the target call later reverts — a simulation does
 * not commit anything. provider may be an ethers provider or any object
 * with an async call({to, data}) method (used by tests).
 */
export async function checkWillPay(provider, willPayAddress, paymentContext) {
  if (!willPayAddress) throw new Error('checkWillPay: willPayAddress is required');
  const ctx = paymentContext?.chainId != null ? paymentContext : buildPaymentContext(paymentContext);
  const data = willPayCalldata(ctx);
  const to = ethers.getAddress(willPayAddress);
  // Simulate the call AS the sender. Sponsors enforce `ctx.sender ==
  // msg.sender` (starter kit docs/SPONSOR_POLICY_NOTES.md: "Decline when
  // ctx.sender != msg.sender"; QuotaGuardSponsorTemplate.sol does exactly
  // that), because during real 0x53 validation the node invokes willPay
  // as the recovered sender. An eth_call with no `from` is evaluated as
  // the zero address, so every such sponsor would decline the simulation
  // even for a tx it would approve on-chain — the preflight would report
  // WILLPAY_DECLINED for a tx the sponsor would actually sponsor.
  // (Found by the reuse-proof campaign, Proof E, Dec 2026: a live probe
  // returned willPay=false with the default `from` and true with
  // from == ctx.sender for the same PaymentContext.)
  const raw = await provider.call({ to, data, from: ethers.getAddress(ctx.sender) });
  const [ok] = willPayIface.decodeFunctionResult('willPay', raw);
  return Boolean(ok);
}

/** Human-readable adapter status. Pass the configured sponsor addresses
 *  (from src/config.js) to have them reported; otherwise they are null —
 *  the adapter never hardcodes them. */
export function adapterStatus(sponsors = {}) {
  return {
    txType: `0x${TX_TYPE_SPONSORED.toString(16)}`,
    paymentContextFields: PAYMENT_CONTEXT_FIELD_COUNT,
    paymentContext: ['chainId', 'sender', 'nonce', 'gasLimit', 'maxFeePerGas', 'effectivePriorityFeePerGas', 'calls', 'payerData'],
    willPaySelector: WILLPAY_SELECTOR,
    willPaySignature: WILLPAY_SIGNATURE,
    implemented: true,
    source: 'code-tsao/pharos-sponsored-tx-challenge-starter-kit @ efd46fd (Atlantic v0.19.0)',
    sponsors: {
      sponsor: sponsors.sponsorAddress ?? null,
      willPay: sponsors.willPayAddress ?? null,
      targetedSponsor: sponsors.targetedSponsorAddress ?? null,
      sponsorRegistry: sponsors.sponsorRegistryAddress ?? null,
    },
    blockedOn: [],
    file: 'src/sponsored/adapter.js',
  };
}
