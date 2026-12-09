// Rule: calldata function-selector allowlist.
//
// A sponsor usually wants to allow only specific functions on an
// allowlisted target (e.g. ReferenceApp.run / GaslessCounter.increment),
// not every function the target exposes. The target-level allowlist rule
// cannot express that, so this rule checks the first 4 bytes of calldata
// against `policy.allowedSelectors`.
//
// Configuration: `policy.allowedSelectors` in the config file, an array of
// 4-byte selectors, e.g. ["0xa444f5e9", "0x7cf5dab0"]. Validated at
// startup (src/policy.js). EMPTY ARRAY = the rule is explicitly DISABLED
// and passes everything — list selectors to turn it on. Empty calldata (a
// plain value transfer) always passes; that is the valueCap rule's job.
//
// Pure: reads only ctx.policy / ctx.tx. No environment variables.

export const selectorAllowlistRule = {
  name: 'selectorAllowlist',
  description:
    'Calldata selector must be in policy.allowedSelectors (empty list = rule disabled); empty calldata passes.',
  check(ctx) {
    const allowed = ctx.policy.allowedSelectors ?? [];
    if (allowed.length === 0) return [];
    const data = typeof ctx.tx?.data === 'string' ? ctx.tx.data : '0x';
    if (data.length <= 2) return [];
    const selector = data.slice(0, 10).toLowerCase();
    return allowed.includes(selector) ? [] : ['SELECTOR_NOT_ALLOWLISTED'];
  },
};
