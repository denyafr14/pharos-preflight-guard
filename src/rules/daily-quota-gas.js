// Rule: daily quota in GAS units — per-sender and global.
//
// Caps are read from ctx.policy, which the policy engine has already
// scaled by the configured quota headroom (see src/policy.js): with a
// headroom of 0.10, preflight denies once usage would pass 90% of the
// nominal cap, reserving the rest for txs already in flight that the
// poll monitor has not seen yet. The on-chain sponsor remains the final
// guard; this rule only narrows the window.

export const dailyQuotaGasRule = {
  name: 'dailyQuotaGas',
  description:
    'Sender and global daily gas usage after this tx must stay within the (headroom-adjusted) daily gas caps.',
  check(ctx) {
    const reasons = [];
    const { policy, usage, estimatedGas } = ctx;
    if (usage.senderGasUsed + estimatedGas > BigInt(policy.perSenderDailyGasCap)) {
      reasons.push('PER_SENDER_GAS_CAP_EXCEEDED');
    }
    if (usage.globalGasUsed + estimatedGas > BigInt(policy.globalDailyGasCap)) {
      reasons.push('GLOBAL_GAS_CAP_EXCEEDED');
    }
    return reasons;
  },
};
