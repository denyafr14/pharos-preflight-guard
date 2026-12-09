// Rule: calldata function-selector allowlist.
//
// A sponsor usually wants to allow only specific functions on an
// allowlisted target (e.g. ReferenceApp.run / GaslessCounter.increment),
// not every function the target exposes. The target-level allowlist rule
// cannot express that, so this rule checks the first 4 bytes of
// calldata against a configured selector set.
//
// Configuration: the PG_ALLOWED_SELECTORS environment variable, a
// comma-separated list of 4-byte selectors, e.g.
//   PG_ALLOWED_SELECTORS=0xa444f5e9,0x7cf5dab0
// When the variable is unset or empty the rule is DISABLED and passes
// everything (so adding the rule to a config without setting the variable
// changes nothing). Empty calldata (a plain value transfer, no function
// call) always passes — value transfers are the valueCap rule's business.
//
// Malformed entries fail loudly (throw) so a typo cannot silently
// disable the check. This rule reads no policy key: the policy shape in
// src/policy.js is unchanged, which is what makes this a pure extension
// — one file here, one import line in src/rules/index.js, one name in
// config `rules`.

export const SELECTOR_RULE_ENV = 'PG_ALLOWED_SELECTORS';

function allowedSelectors() {
  const raw = process.env[SELECTOR_RULE_ENV];
  if (raw == null || raw.trim() === '') return null; // disabled
  const selectors = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const s of selectors) {
    if (!/^0x[0-9a-f]{8}$/.test(s)) {
      throw new Error(
        `selectorAllowlist: invalid selector in ${SELECTOR_RULE_ENV}: ${s} ` +
          `(expected 4-byte selectors like 0xa444f5e9)`,
      );
    }
  }
  return new Set(selectors);
}

export const selectorAllowlistRule = {
  name: 'selectorAllowlist',
  description:
    'Calldata selector must be in PG_ALLOWED_SELECTORS (unset = rule disabled); empty calldata passes.',
  check(ctx) {
    const allowed = allowedSelectors();
    if (allowed == null) return [];
    const data = typeof ctx.tx?.data === 'string' ? ctx.tx.data : '0x';
    if (data.length <= 2) return []; // no function call
    const selector = data.slice(0, 10).toLowerCase();
    return allowed.has(selector) ? [] : ['SELECTOR_NOT_ALLOWLISTED'];
  },
};
