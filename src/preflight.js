// Preflight flow — simulate, policy-check, and re-check immediately
// before signing.
//
// This is the mitigation for the simulation-vs-submission gap (see README
// "Known limitations"): an eth_call + estimateGas round-trip describes the
// chain state at one moment. Between that check and the tx being signed
// and included, state can change (a storage slot flips, the gas price
// moves, another sender drains quota). This module narrows that window
// three ways, and is honest about what it cannot close:
//
//   1. The estimate buffer (config `estimateBuffer`, default 1.20x) sizes
//      the gasLimit above the raw estimate, and the policy checks the
//      BUFFERED figure — the worst case the sponsor could be charged.
//   2. The maxFeePerGas that would be encoded is clamped to the policy
//      ceiling, and the adapter enforces the same ceiling again at encode
//      time (it throws instead of signing an over-ceiling tx).
//   3. `preflightCheck()` re-runs simulation + policy (+ willPay, when a
//      willPay address is configured) immediately before signing, and
//      aborts with RECHECK_CHANGED if the decision flipped or the
//      numbers moved. `verifyBeforeSign()` is the integration point: it
//      runs that re-check and only then invokes the caller's sign
//      callback. The CLI itself never signs — it has no private key — so
//      this is the hook a signing caller uses.
//
// What remains unfixable off-chain: even a re-check that passes can be
// stale by the time the tx is included in a block. Only the on-chain
// sponsor (willPay during 0x53 validation) can atomically refuse a tx.
// This module shrinks the window; it does not remove it.

import { evaluatePolicy, REASONS } from './policy.js';
import { simulateTx } from './simulator.js';
import { buildPaymentContext, checkWillPay } from './sponsored/adapter.js';
import { defaultRules } from './rules/index.js';

/**
 * Suggest the fee fields to encode for a tx that passed preflight:
 * gasLimit = the buffered estimate (or the declared gasLimit when no
 * simulation is available), maxFeePerGas = the tx/network price clamped
 * down to the policy ceiling. Never above the ceiling.
 */
export function encodeParams(policy, tx, simulation) {
  const gasLimit =
    simulation?.sizedGasLimit != null
      ? BigInt(simulation.sizedGasLimit)
      : tx.gasLimit != null
        ? BigInt(tx.gasLimit)
        : null;
  const ceiling = BigInt(policy.maxGasPriceWei);
  const price =
    tx.gasPriceWei != null
      ? BigInt(tx.gasPriceWei)
      : simulation?.gasPriceWei != null
        ? BigInt(simulation.gasPriceWei)
        : ceiling;
  return { gasLimit, maxFeePerGas: price > ceiling ? ceiling : price, ceiling };
}

async function willPayOnce(provider, config, tx, simulation, encode) {
  // No willPay address configured = the operator did not ask for this check.
  // Once one IS configured, "could not check" is NOT a pass: see unavailable().
  if (!config.willPayAddress) return { checked: false, ok: null, error: null };
  if (typeof provider.getTransactionCount !== 'function') {
    return { checked: false, ok: null, error: 'provider cannot report the sender nonce, willPay skipped' };
  }
  try {
    const nonce = await provider.getTransactionCount(tx.from);
    const ctx = buildPaymentContext({
      chainId: config.chainId,
      sender: tx.from,
      nonce,
      gasLimit: encode.gasLimit ?? 0n,
      maxFeePerGas: encode.maxFeePerGas,
      maxPriorityFeePerGas: 0n,
      to: tx.to,
      value: tx.valueWei ?? 0,
      data: tx.data ?? '0x',
      payerData: '0x',
    });
    const ok = await checkWillPay(provider, config.willPayAddress, ctx);
    return { checked: true, ok, error: null };
  } catch (err) {
    // willPay simulation failing is NOT a policy fact (RPC hiccup, sponsor
    // not deployed at that address, ...) — report it, do not invent a DENY.
    return { checked: false, ok: null, error: err?.message ?? String(err) };
  }
}

/** willPay was requested + configured but produced no answer => fail closed. */
function unavailable(config, wp, wanted) {
  return Boolean(wanted && config.willPayAddress && !wp.checked);
}

function evaluateOnce(config, tx, simulation, usage, extraRules = []) {
  // Rule composition: configured names, then rules injected through the
  // API (config.customRules from loadConfig overrides, plus any
  // customRules passed to this preflightCheck call). A hand-built config
  // without `rules` means "all built-in rules" — the injected ones are
  // appended to that default set, never a replacement for it.
  const injected = [...(config.customRules ?? []), ...extraRules];
  const rules =
    config.rules == null
      ? injected.length
        ? [...defaultRules(), ...injected]
        : null
      : [...config.rules, ...injected];
  return evaluatePolicy(config.policy, tx, simulation, usage, {
    rules,
    quotaHeadroom: config.quotaHeadroom,
  });
}

/**
 * Full preflight: simulate + policy (+ willPay when configured), then —
 * when the first pass ALLOWs and `recheck` is on — immediately re-run
 * simulation + policy (+ willPay) and abort if anything changed.
 *
 * @param {object} args  { provider, tx, config, tracker?, recheck?: bool,
 *   willPay?: bool, customRules?: rule[] }
 *   customRules: rule objects { name, check(ctx) } injected for this one
 *   call — appended to config.rules and config.customRules, run through
 *   the same evaluatePolicy path. No edit to src/rules/index.js needed.
 * @returns the final decision object: { decision, reasons, rules,
 *   estimatedGas, estimatedCostWei, revertReason, quotaAfter,
 *   encode: { gasLimit, maxFeePerGas, ceiling },
 *   simulation, rechecked, recheckChanged?, willPay: {checked, ok, error} }
 */
export async function preflightCheck({ provider, tx, config, tracker = null, recheck = true, willPay = true, customRules = [] }) {
  const usage = tracker ? tracker.usageFor(tx.from) : {};
  const simulation = await simulateTx(provider, tx, { estimateBuffer: config.estimateBuffer });
  const result = evaluateOnce(config, tx, simulation, usage, customRules);
  const encode = encodeParams(config.policy, tx, simulation);
  const wp = willPay ? await willPayOnce(provider, config, tx, simulation, encode) : { checked: false, ok: null, error: null };

  const base = {
    ...result,
    encode,
    simulation,
    rechecked: false,
    recheckChanged: false,
    willPay: wp,
  };
  if (wp.checked && wp.ok === false) {
    return {
      ...base,
      decision: 'DENY',
      reasons: [...new Set([...result.reasons, REASONS.WILLPAY_DECLINED])],
    };
  }
  if (unavailable(config, wp, willPay)) {
    return {
      ...base,
      decision: 'DENY',
      reasons: [...new Set([...result.reasons, REASONS.WILLPAY_UNAVAILABLE])],
    };
  }
  if (result.decision === 'DENY' || !recheck) return base;

  // --- re-check immediately before signing -------------------------------
  const simulation2 = await simulateTx(provider, tx, { estimateBuffer: config.estimateBuffer });
  const usage2 = tracker ? tracker.usageFor(tx.from) : {};
  const result2 = evaluateOnce(config, tx, simulation2, usage2, customRules);
  const encode2 = encodeParams(config.policy, tx, simulation2);
  const wp2 = willPay ? await willPayOnce(provider, config, tx, simulation2, encode2) : { checked: false, ok: null, error: null };

  const numbersMoved =
    simulation2.estimatedGas !== simulation.estimatedGas ||
    simulation2.gasPriceWei !== simulation.gasPriceWei ||
    simulation2.reverted !== simulation.reverted;
  const wp2Unavailable = unavailable(config, wp2, willPay);
  const decisionChanged =
    result2.decision === 'DENY' || (wp2.checked && wp2.ok === false) || wp2Unavailable || numbersMoved;
  if (!decisionChanged) {
    return { ...base, rechecked: true, simulation: simulation2, encode: encode2, willPay: wp2 };
  }
  const reasons = [...new Set([...result2.reasons, REASONS.RECHECK_CHANGED, ...(wp2.checked && wp2.ok === false ? [REASONS.WILLPAY_DECLINED] : []), ...(wp2Unavailable ? [REASONS.WILLPAY_UNAVAILABLE] : [])])];
  return {
    ...result2,
    reasons,
    encode: encode2,
    simulation: simulation2,
    rechecked: true,
    recheckChanged: true,
    firstSimulation: simulation,
    willPay: wp2,
  };
}

/**
 * The sign-time hook. Runs the full preflight (including the re-check)
 * and only invokes the caller's `sign(encode)` callback when the final
 * decision is ALLOW. On any DENY it throws — nothing is signed.
 * `sign` receives { gasLimit, maxFeePerGas, ceiling } plus the tx, and
 * returns whatever the caller needs (e.g. the adapter's encode result).
 * This module never holds a key and never broadcasts.
 */
export async function verifyBeforeSign({ provider, tx, config, tracker = null, sign }) {
  if (typeof sign !== 'function') throw new Error('verifyBeforeSign: a sign callback is required');
  const check = await preflightCheck({ provider, tx, config, tracker, recheck: true });
  if (check.decision !== 'ALLOW') {
    throw new Error(
      `preflight re-check failed (${check.reasons.join(', ')}) — refusing to sign. ` +
        'Re-run the check when chain state settles; do not sign the stale tx.',
    );
  }
  return sign({ ...tx, gasLimit: check.encode.gasLimit, maxFeePerGas: check.encode.maxFeePerGas });
}
