// Rule: daily quota in WEI (actual spend) — per-sender and global.
//
// Gas caps bound the worst case a tx can burn; wei caps bound what the
// sponsor actually pays at the tx's gas price. A tx must pass both: a
// cheap-gas tx can exhaust the gas cap while a pricey one exhausts the
// cost cap first. Caps here are the headroom-adjusted ones from ctx.policy.

export const dailyQuotaCostRule = {
  name: 'dailyQuotaCost',
  description:
    'Sender and global daily cost after this tx must stay within the (headroom-adjusted) daily cost caps.',
  check(ctx) {
    const reasons = [];
    const { policy, usage, estimatedCostWei } = ctx;
    if (usage.senderCostWeiUsed + estimatedCostWei > BigInt(policy.perSenderDailyCostCapWei)) {
      reasons.push('PER_SENDER_COST_CAP_EXCEEDED');
    }
    if (usage.globalCostWeiUsed + estimatedCostWei > BigInt(policy.globalDailyCostCapWei)) {
      reasons.push('GLOBAL_COST_CAP_EXCEEDED');
    }
    return reasons;
  },
};
