// Transaction simulator — asks the RPC what a tx would do, without
// sending anything.
//
// Three read-only RPC calls:
//   1. eth_call   (provider.call) — does the tx revert? With what reason?
//   2. eth_estimateGas — how much gas would it use?
//   3. eth_gasPrice / fee data — for the cost estimate.
// Plus eth_gasPrice / fee data for the cost estimate.
//
// Gas sizing: the returned `sizedGasLimit` is ceil(eth_estimateGas *
// estimateBuffer), the buffer defaulting to 1.20 (the starter kit guide's
// sizing) and configurable via config `estimateBuffer`. The sized figure
// — not the raw estimate — is what the policy engine checks and what
// should be encoded as the tx's gasLimit, because quota is reserved
// upfront on gasLimit * maxFeePerGas. The raw estimate is still reported
// as `estimatedGas` so the buffer is visible, not hidden.
//
// `estimatedCostWei` here is the NETWORK-PRICE estimate (sized gas *
// current gasPrice). It is informational only: the policy engine
// (src/policy.js) re-derives the cost the caps see as the on-chain
// reservation, sizedGasLimit * maxFeePerGas-as-encoded (effective price
// clamped to the policy ceiling), because the network price can be far
// below the fee the tx is actually encoded with.
//
// If the RPC is unreachable, or the tx cannot be estimated (e.g. it would
// revert, or the target is a dummy address with no code), the simulator
// reports `available: false` with a reason instead of inventing numbers.
// The policy engine then falls back to the tx's declared gasLimit as the
// worst case. Simulation NEVER broadcasts a transaction.

import { formatEther } from 'ethers';

export const FALLBACK_GAS = 100_000n;

/** ceil(raw * buffer) in exact integer math (buffer scaled to 1e4). */
export function applyEstimateBuffer(rawGas, buffer) {
  const bps = BigInt(Math.round(Number(buffer) * 10000));
  if (bps <= 10000n) throw new Error(`estimateBuffer must be > 1, got: ${buffer}`);
  return (BigInt(rawGas) * bps + 9999n) / 10000n;
}

/**
 * @param {object} provider  ethers JsonRpcProvider
 * @param {object} tx  { from, to, valueWei?, gasLimit?, gasPriceWei?, data? }
 * @param {object} opts  { estimateBuffer?: number } (default 1.20)
 * @returns {Promise<{ available, estimatedGas, sizedGasLimit, estimatedCostWei,
 *   gasPriceWei, reverted, revertReason, callReverted, error? }>}
 */
export async function simulateTx(provider, tx, { estimateBuffer = 1.2 } = {}) {
  const callTx = {
    from: tx.from,
    to: tx.to,
    value: tx.valueWei != null ? BigInt(tx.valueWei) : 0n,
    data: tx.data ?? '0x',
  };
  if (tx.gasLimit != null) callTx.gasLimit = BigInt(tx.gasLimit);

  let gasPriceWei = null;
  try {
    const fee = await provider.getFeeData();
    gasPriceWei = fee.gasPrice ?? fee.maxFeePerGas ?? null;
  } catch (err) {
    // Fee data is nice-to-have; gasLimit fallback still lets policy run.
    gasPriceWei = null;
  }
  // An explicit gas price in the tx file wins over the network's.
  if (tx.gasPriceWei != null) gasPriceWei = BigInt(tx.gasPriceWei);

  // 1. eth_call — revert detection.
  let reverted = false;
  let revertReason = null;
  let callOk = true;
  try {
    await provider.call(callTx);
  } catch (err) {
    callOk = false;
    // ethers v6 surfaces reverts as CALL_EXCEPTION with a reason when the
    // contract returned one; anything else (no code, bad address) is also
    // a "this tx would not execute cleanly" signal.
    reverted = true;
    revertReason = extractRevertReason(err);
  }

  // 2. eth_estimateGas — only meaningful if the call did not revert.
  let estimatedGas = null;
  let estimateError = null;
  try {
    estimatedGas = await provider.estimateGas(callTx);
  } catch (err) {
    estimateError = err;
    estimatedGas = null;
  }

  const available = callOk && estimatedGas != null;
  // Worst-case gas for quota purposes: the buffered figure that would be
  // encoded, else the declared gasLimit, else the generic fallback.
  const gasForCost =
    estimatedGas != null
      ? applyEstimateBuffer(estimatedGas, estimateBuffer)
      : tx.gasLimit != null
        ? BigInt(tx.gasLimit)
        : FALLBACK_GAS;
  const estimatedCostWei = gasPriceWei != null ? gasForCost * gasPriceWei : null;

  return {
    available,
    estimatedGas,
    sizedGasLimit: estimatedGas != null ? gasForCost : null,
    estimateBuffer,
    estimatedCostWei,
    gasPriceWei,
    reverted,
    revertReason,
    callReverted: !callOk,
    error: available ? null : (estimateError?.message ?? 'eth_call reverted or estimation failed'),
  };
}

function extractRevertReason(err) {
  if (!err) return 'unknown revert';
  if (typeof err.reason === 'string' && err.reason) return err.reason;
  if (typeof err.message === 'string') {
    // ethers CALL_EXCEPTION messages look like:
    // "execution reverted: <reason>" or "missing revert data..."
    const m = err.message.match(/execution reverted(?::\s*(.*))?/i);
    if (m) return m[1]?.trim() || 'execution reverted (no reason string)';
    return err.message.slice(0, 200);
  }
  return String(err).slice(0, 200);
}

/** Format a wei cost as a human-readable "<amount> <symbol>" string. */
export function formatCost(wei, tokenSymbol = '') {
  if (wei == null) return 'unknown';
  const amount = formatEther(wei);
  return tokenSymbol ? `${amount} ${tokenSymbol}` : amount;
}
