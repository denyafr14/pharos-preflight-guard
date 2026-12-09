// Policy engine — the heart of Preflight Guard.
//
// Pure, synchronous, no network, no secrets. Every decision is explainable:
// `evaluate()` returns ALLOW or DENY plus a list of machine-readable reasons,
// so a sponsor (or a reviewer reproducing a submission) can see exactly why
// a transaction was sponsored or refused.
//
// The checks themselves live in src/rules/ as composable rule modules
// behind one interface (see src/rules/index.js). This file only:
//   - owns the policy shape, defaults and validation,
//   - computes the tx's estimated gas / cost / effective gas price,
//   - applies the quota headroom to the daily caps,
//   - runs the configured rule set and aggregates the reasons.
//
// Quota accounting is in GAS UNITS and in WEI side by side:
//   - gas caps bound the worst case a single tx can burn, even if the tx
//     reverts (a revert still consumes gas — see REVERT_WOULD_CONSUME_QUOTA).
//   - wei caps bound the sponsor's actual spend at the tx's gas price.
// A tx must pass BOTH to be allowed.
//
// Daily caps reset on UTC date change; the caller (QuotaTracker) owns the
// "usage so far" numbers and passes them in. This module never touches disk.

import { isAddress, normaliseAddress } from './addresses.js';
import { defaultRules, resolveRules } from './rules/index.js';

export { isAddress, normaliseAddress };

export const REASONS = {
  SENDER_NOT_ALLOWLISTED: 'SENDER_NOT_ALLOWLISTED',
  TARGET_NOT_ALLOWLISTED: 'TARGET_NOT_ALLOWLISTED',
  TARGET_BLOCKLISTED: 'TARGET_BLOCKLISTED',
  GAS_LIMIT_TOO_HIGH: 'GAS_LIMIT_TOO_HIGH',
  GAS_PRICE_TOO_HIGH: 'GAS_PRICE_TOO_HIGH',
  VALUE_TOO_HIGH: 'VALUE_TOO_HIGH',
  PER_SENDER_GAS_CAP_EXCEEDED: 'PER_SENDER_GAS_CAP_EXCEEDED',
  PER_SENDER_COST_CAP_EXCEEDED: 'PER_SENDER_COST_CAP_EXCEEDED',
  GLOBAL_GAS_CAP_EXCEEDED: 'GLOBAL_GAS_CAP_EXCEEDED',
  GLOBAL_COST_CAP_EXCEEDED: 'GLOBAL_COST_CAP_EXCEEDED',
  REVERT_WOULD_CONSUME_QUOTA: 'REVERT_WOULD_CONSUME_QUOTA',
  // Produced by the preflight flow (src/preflight.js), not by a rule:
  RECHECK_CHANGED: 'RECHECK_CHANGED',
  WILLPAY_UNAVAILABLE: 'WILLPAY_UNAVAILABLE',
  ESTIMATE_UNAVAILABLE: 'ESTIMATE_UNAVAILABLE',
  GAS_PRICE_UNKNOWN: 'GAS_PRICE_UNKNOWN',
  SELECTOR_NOT_ALLOWLISTED: 'SELECTOR_NOT_ALLOWLISTED',
  WILLPAY_DECLINED: 'WILLPAY_DECLINED',
  MISSING_FIELD: 'MISSING_FIELD',
  INVALID_ADDRESS: 'INVALID_ADDRESS',
};

/**
 * Default policy. Fail-closed: every cap is 0 and both allowlists are
 * empty, so a policy with nothing configured approves NOTHING. There are
 * no network- or challenge-specific numbers here — every limit must come
 * from the config file / environment (see src/config.js and
 * config.example.json). A zero cap is a deliberate "not configured",
 * not a usable limit.
 */
export function defaultPolicy() {
  return {
    allowedSenders: [],
    allowedTargets: [],
    blockedTargets: [],
    // 4-byte calldata selectors (e.g. '0x7cf5dab0') for the selectorAllowlist
    // rule. EMPTY = that rule is explicitly disabled (passes everything).
    allowedSelectors: [],
    maxGasPerTx: 0,
    maxGasPriceWei: 0n,
    maxValueWei: 0n,
    perSenderDailyGasCap: 0,
    perSenderDailyCostCapWei: 0n,
    globalDailyGasCap: 0,
    globalDailyCostCapWei: 0n,
  };
}

const WEI_KEYS = new Set(['maxGasPriceWei', 'maxValueWei', 'perSenderDailyCostCapWei', 'globalDailyCostCapWei']);
const GAS_KEYS = new Set(['maxGasPerTx', 'perSenderDailyGasCap', 'globalDailyGasCap']);
const LIST_KEYS = new Set(['allowedSenders', 'allowedTargets', 'blockedTargets']);
const SELECTOR_RE = /^0x[0-9a-fA-F]{8}$/;

function toNonNegativeInt(value, key) {
  let n;
  try {
    n = typeof value === 'bigint' ? value : BigInt(value);
  } catch {
    throw new Error(`policy error: ${key} must be a non-negative integer, got: ${JSON.stringify(value)}`);
  }
  if (n < 0n) throw new Error(`policy error: ${key} must be a non-negative integer, got: ${value}`);
  return n;
}

/**
 * Validate a fully merged policy object. Throws with a clear message on
 * the first problem (bad address, negative cap, non-integer). Called by
 * loadPolicy() and by the config loader, so a bad config fails at
 * startup instead of silently approving or denying at runtime.
 */
export function validatePolicy(policy) {
  for (const key of LIST_KEYS) {
    if (!Array.isArray(policy[key])) throw new Error(`policy error: ${key} must be an array of addresses`);
    for (const addr of policy[key]) {
      if (!isAddress(addr)) throw new Error(`policy error: ${key} contains an invalid address: ${addr}`);
    }
  }
  if (!Array.isArray(policy.allowedSelectors)) {
    throw new Error('policy error: allowedSelectors must be an array of 4-byte selectors');
  }
  for (const sel of policy.allowedSelectors) {
    if (typeof sel !== 'string' || !SELECTOR_RE.test(sel)) {
      throw new Error(`policy error: allowedSelectors contains an invalid selector: ${sel} (expected e.g. 0xa444f5e9)`);
    }
  }
  for (const key of [...GAS_KEYS, ...WEI_KEYS]) {
    toNonNegativeInt(policy[key], key);
  }
  return policy;
}

/**
 * Merge a user-supplied policy object (JSON-friendly: numbers may arrive as
 * strings for wei values) over the fail-closed defaults. Throws on unknown
 * keys so a typo in config fails loudly instead of silently doing nothing,
 * and on any invalid value (see validatePolicy).
 */
export function loadPolicy(raw = {}) {
  const policy = defaultPolicy();
  const known = new Set(Object.keys(policy));
  for (const [key, value] of Object.entries(raw)) {
    if (!known.has(key)) throw new Error(`Unknown policy key: ${key}`);
    if (WEI_KEYS.has(key) && typeof value === 'string') {
      policy[key] = toNonNegativeInt(value, key);
    } else if (LIST_KEYS.has(key) && Array.isArray(value)) {
      policy[key] = value.map(normaliseAddress);
    } else if (key === 'allowedSelectors' && Array.isArray(value)) {
      policy[key] = value.map((s) => (typeof s === 'string' ? s.toLowerCase() : s));
    } else {
      policy[key] = value;
    }
  }
  return validatePolicy(policy);
}

/**
 * Scale a daily cap down by the quota headroom reserve, in exact integer
 * math: effective = cap * (1 - headroom). A headroom of 0.10 reserves 10%
 * of the nominal cap for txs already in flight that the poll monitor has
 * not seen yet (see README "Known limitations"). headroom 0 = no reserve.
 */
export function applyHeadroom(cap, headroom) {
  if (!headroom) return BigInt(cap);
  const bps = BigInt(Math.round(Number(headroom) * 10000));
  if (bps < 0n || bps > 10000n) {
    throw new Error(`policy error: quotaHeadroom must be between 0 and 1, got: ${headroom}`);
  }
  return (BigInt(cap) * (10000n - bps)) / 10000n;
}

/**
 * @param {object} policy  loaded via loadPolicy()
 * @param {object} tx  { from, to, valueWei?, gasLimit?, gasPriceWei?, data? }
 * @param {object} simulation  { estimatedGas?, sizedGasLimit?, estimatedCostWei?,
 *   gasPriceWei?, reverted?, revertReason? } — produced by src/simulator.js,
 *   or hand-built in tests. Missing fields fall back to the tx's own
 *   declared gasLimit / gasPrice. NOTE: simulation.estimatedCostWei is the
 *   simulator's network-price estimate; the engine does NOT trust it for
 *   the caps — the cost the rules see is the on-chain reservation,
 *   estimatedGas * min(effective price, policy ceiling) (see below).
 * @param {object} usage  { senderGasUsed, senderCostWeiUsed, globalGasUsed, globalCostWeiUsed }
 * @param {object} opts  { rules?: string[] | rule objects, quotaHeadroom?: number }
 *   rules: names from the registry (src/rules/index.js) or rule objects
 *   with { name, check(ctx) }; null = all built-in rules in canonical order.
 *   quotaHeadroom: fraction of each daily cap held in reserve (0 = none).
 * @returns {{ decision: 'ALLOW'|'DENY', reasons: string[], rules: string[],
 *   estimatedGas: bigint, estimatedCostWei: bigint, revertReason: string|null,
 *   quotaAfter: {senderGas, senderCostWei, globalGas, globalCostWei} }}
 */
export function evaluatePolicy(policy, tx, simulation = {}, usage = {}, opts = {}) {
  const senderGasUsed = BigInt(usage.senderGasUsed ?? 0);
  const senderCostWeiUsed = BigInt(usage.senderCostWeiUsed ?? 0);
  const globalGasUsed = BigInt(usage.globalGasUsed ?? 0);
  const globalCostWeiUsed = BigInt(usage.globalCostWeiUsed ?? 0);

  // --- shape validation -------------------------------------------------
  if (!tx || typeof tx !== 'object') {
    return deny(['MISSING_FIELD'], 0n, 0n, senderGasUsed, senderCostWeiUsed, globalGasUsed, globalCostWeiUsed, []);
  }
  const reasons = [];
  for (const field of ['from', 'to']) {
    if (!tx[field]) reasons.push(`${REASONS.MISSING_FIELD}:${field}`);
    else if (!isAddress(tx[field])) reasons.push(`${REASONS.INVALID_ADDRESS}:${field}`);
  }

  const gasLimit = tx.gasLimit != null ? BigInt(tx.gasLimit) : null;
  const gasPriceWei = tx.gasPriceWei != null ? BigInt(tx.gasPriceWei) : null;
  const effectiveGasPrice =
    gasPriceWei ?? (simulation.gasPriceWei != null ? BigInt(simulation.gasPriceWei) : null);

  // Estimated gas of THIS tx. The simulator's buffered gasLimit
  // (sizedGasLimit = ceil(estimate * buffer)) wins when present — it is
  // the gasLimit that would actually be encoded, i.e. the worst case the
  // sponsor could be charged. Otherwise the raw estimate, else the
  // declared gas limit, else the generic fallback.
  const estimatedGas =
    simulation.sizedGasLimit != null
      ? BigInt(simulation.sizedGasLimit)
      : simulation.estimatedGas != null
        ? BigInt(simulation.estimatedGas)
        : gasLimit ?? 100_000n;
  // Cost of THIS tx — the ON-CHAIN RESERVATION, not the network-price
  // estimate. When a 0x53 tx is validated the sponsor reserves
  // gasLimit * maxFeePerGas upfront, and the maxFeePerGas that will be
  // encoded is the effective price clamped to the policy ceiling (see
  // encodeParams in src/preflight.js — same precedence, same clamp).
  // The simulator's estimatedCostWei is only a network-price estimate
  // (gas * current gasPrice) and must NOT be trusted for the caps: a
  // simulation made at 1 gwei says nothing about a tx encoded at 10.
  // When the effective price is unknown the cost is 0 here and the
  // GAS_PRICE_UNKNOWN invariant below DENYs the tx anyway.
  const encodedMaxFeePerGas =
    effectiveGasPrice != null
      ? effectiveGasPrice > BigInt(policy.maxGasPriceWei)
        ? BigInt(policy.maxGasPriceWei)
        : effectiveGasPrice
      : null;
  const estimatedCostWei =
    encodedMaxFeePerGas != null
      ? estimatedGas * encodedMaxFeePerGas
      : simulation.estimatedCostWei != null
        ? BigInt(simulation.estimatedCostWei)
        : 0n;

  // --- rule composition -------------------------------------------------
  // Daily caps are scaled by the headroom reserve BEFORE the rules see
  // them, so rules stay simple ("usage after this tx <= cap") and the
  // reserve applies uniformly to every daily-cap rule.
  const headroom = opts.quotaHeadroom ?? 0;
  const effectivePolicy = {
    ...policy,
    perSenderDailyGasCap: applyHeadroom(policy.perSenderDailyGasCap, headroom),
    perSenderDailyCostCapWei: applyHeadroom(policy.perSenderDailyCostCapWei, headroom),
    globalDailyGasCap: applyHeadroom(policy.globalDailyGasCap, headroom),
    globalDailyCostCapWei: applyHeadroom(policy.globalDailyCostCapWei, headroom),
  };

  // --- fail-closed invariants (engine level, NOT rules) -------------------
  // These hold even when a custom `rules` list omits a rule: a tx whose
  // gas or price is unknown must never be approved on a made-up number.
  if (simulation.available === false && !simulation.reverted) {
    reasons.push(REASONS.ESTIMATE_UNAVAILABLE);
  }
  if (effectiveGasPrice == null) reasons.push(REASONS.GAS_PRICE_UNKNOWN);

  const rules = resolveRuleOpt(opts.rules);
  const ctx = {
    policy: effectivePolicy,
    tx,
    simulation,
    usage: { senderGasUsed, senderCostWeiUsed, globalGasUsed, globalCostWeiUsed },
    estimatedGas,
    estimatedCostWei,
    effectiveGasPrice,
  };
  for (const rule of rules) {
    reasons.push(...rule.check(ctx));
  }

  const decision = reasons.length === 0 ? 'ALLOW' : 'DENY';
  return {
    decision,
    reasons,
    rules: rules.map((r) => r.name),
    estimatedGas,
    estimatedCostWei,
    revertReason: simulation.revertReason ?? null,
    quotaAfter: {
      senderGas: senderGasUsed + estimatedGas,
      senderCostWei: senderCostWeiUsed + estimatedCostWei,
      globalGas: globalGasUsed + estimatedGas,
      globalCostWei: globalCostWeiUsed + estimatedCostWei,
    },
  };

  function deny(rs, gas, cost, sg, sc, gg, gc, ruleNames) {
    return {
      decision: 'DENY',
      reasons: rs,
      rules: ruleNames,
      estimatedGas: gas,
      estimatedCostWei: cost,
      revertReason: null,
      quotaAfter: { senderGas: sg, senderCostWei: sc, globalGas: gg, globalCostWei: gc },
    };
  }
}

function resolveRuleOpt(rules) {
  if (rules == null) return defaultRules();
  if (!Array.isArray(rules)) {
    throw new Error('policy error: opts.rules must be an array of rule names or rule objects');
  }
  return rules.map((r) => {
    if (typeof r === 'string') return resolveRules([r])[0]; // throws on unknown name
    if (r && typeof r.name === 'string' && typeof r.check === 'function') return r;
    throw new Error('policy error: each rule must be a rule name or { name, check(ctx) } (see src/rules/index.js)');
  });
}
