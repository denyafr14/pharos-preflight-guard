// Rule registry — the one documented interface for policy composition.
//
// A RULE is a plain object:
//
//   {
//     name: 'gasCap',                       // unique, kebab/camel id
//     description: 'One line, shown in --help / docs.',
//     check(ctx) -> string[],               // [] = pass; otherwise reason codes
//   }
//
// The check context `ctx` is:
//
//   {
//     policy,              // the loaded policy (daily caps already scaled by
//                          // the configured quota headroom — see policy.js)
//     tx,                  // { from, to, valueWei?, gasLimit?, gasPriceWei?, data? }
//     simulation,          // raw simulator output ({ estimatedGas, sizedGasLimit,
//                          //   estimatedCostWei, reverted, revertReason, ... })
//     usage,               // bigints: senderGasUsed, senderCostWeiUsed,
//                          //   globalGasUsed, globalCostWeiUsed
//     estimatedGas,        // bigint — buffered gas that would be encoded
//     estimatedCostWei,    // bigint — worst-case cost of this tx
//     effectiveGasPrice,   // bigint | null
//   }
//
// Rules are pure and synchronous: no network, no disk, no secrets. The
// policy engine (src/policy.js) only computes the numbers and runs the
// rules in order, collecting reasons. To add a rule, write a module like
// the ones in this directory, register it in RULES below, and list its
// name in config `rules` — the core engine does not change. To remove
// one, drop its name from config `rules` (or from DEFAULT_RULES).
//
// Order matters only for the order reasons are reported; every enabled
// rule runs even after another one fails, so a DENY lists ALL violations.

import { allowlistRule } from './allowlist.js';
import { gasCapRule } from './gas-cap.js';
import { gasPriceCapRule } from './gas-price-cap.js';
import { valueCapRule } from './value-cap.js';
import { dailyQuotaGasRule } from './daily-quota-gas.js';
import { dailyQuotaCostRule } from './daily-quota-cost.js';
import { revertCostRule } from './revert-cost.js';
import { selectorAllowlistRule } from './selector-allowlist.js';

/** Canonical rule order: allowlist first, then per-tx ceilings, then quotas. */
export const RULES = [
  allowlistRule,
  selectorAllowlistRule,
  gasCapRule,
  gasPriceCapRule,
  valueCapRule,
  dailyQuotaGasRule,
  dailyQuotaCostRule,
  revertCostRule,
];

/** Names of all built-in rules, in canonical order. */
export const RULE_NAMES = RULES.map((r) => r.name);

/** Default rule set: every built-in rule, in canonical order. */
export function defaultRules() {
  return [...RULES];
}

/**
 * Resolve a list of rule names (from config) to rule objects, in the
 * order listed. Throws on an unknown name so a typo fails loudly.
 * Pass null/undefined for the default set.
 */
export function resolveRules(names) {
  if (names == null) return defaultRules();
  if (!Array.isArray(names)) throw new Error(`rules must be an array of rule names, got: ${JSON.stringify(names)}`);
  const byName = new Map(RULES.map((r) => [r.name, r]));
  return names.map((name) => {
    const rule = byName.get(name);
    if (!rule) {
      throw new Error(
        `Unknown rule: ${name} (known rules: ${RULE_NAMES.join(', ')}). ` +
          `Add a rule module under src/rules/ and register it in src/rules/index.js.`,
      );
    }
    return rule;
  });
}

/**
 * Validate a rule-name list (config layer). Returns the names unchanged;
 * throws on unknown names. Accepts null/undefined (= defaults).
 */
export function validateRuleNames(names) {
  if (names == null) return names;
  resolveRules(names); // throws on unknown
  return names;
}

/**
 * Validate rule OBJECTS injected through the API (loadConfig
 * `overrides.customRules`, or the `customRules` option of preflightCheck)
 * — the way to add a rule WITHOUT editing this registry or any file
 * under src/rules/. Returns the array unchanged (default []).
 * Throws loudly on a bad shape or on a name that collides with a
 * built-in rule, so a typo or an accidental shadowing can never
 * silently change what the guard enforces.
 */
export function validateCustomRules(rules) {
  if (rules == null) return [];
  if (!Array.isArray(rules)) {
    throw new Error('customRules must be an array of rule objects { name, description?, check(ctx) }');
  }
  const seen = new Set(RULE_NAMES);
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') {
      throw new Error('customRules: each rule must be an object { name, check(ctx) }');
    }
    if (typeof rule.name !== 'string' || rule.name.trim() === '') {
      throw new Error('customRules: each rule needs a non-empty string name');
    }
    if (typeof rule.check !== 'function') {
      throw new Error(`customRules: rule "${rule.name}" needs a check(ctx) function`);
    }
    if (seen.has(rule.name)) {
      throw new Error(
        `customRules: rule name "${rule.name}" already exists as a built-in rule — pick a different name`,
      );
    }
    seen.add(rule.name);
  }
  return rules;
}
