// Rule: per-transaction gas ceiling.
//
// Checks BOTH the tx's declared gasLimit and the simulation's (buffered)
// estimated gas. The buffered estimate is what gets encoded as the tx's
// gasLimit, so a tx whose estimate alone would breach the cap must be
// denied even if its declared gasLimit looks small.

export const gasCapRule = {
  name: 'gasCap',
  description: 'Declared gasLimit and buffered estimated gas must both be <= maxGasPerTx.',
  check(ctx) {
    const reasons = [];
    const cap = BigInt(ctx.policy.maxGasPerTx);
    if (ctx.tx.gasLimit != null && BigInt(ctx.tx.gasLimit) > cap) {
      reasons.push('GAS_LIMIT_TOO_HIGH');
    } else if (ctx.estimatedGas > cap) {
      reasons.push('GAS_LIMIT_TOO_HIGH');
    }
    return reasons;
  },
};
