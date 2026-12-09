// Rule: revert-cost.
//
// Documented Pharos behaviour (challenge Notion §2): an application-level
// revert STILL consumes sponsor quota and charges gas to the payer. So a
// tx that simulation says will revert must NOT be sponsored: sponsoring it
// burns quota for zero effect. The policy engine still reports the cost
// the tx *would* have burned, so the saving is visible.

export const revertCostRule = {
  name: 'revertCost',
  description: 'A tx that simulation says will revert is denied sponsorship (reverts still burn quota).',
  check(ctx) {
    if (ctx.simulation?.reverted) return ['REVERT_WOULD_CONSUME_QUOTA'];
    return [];
  },
};
