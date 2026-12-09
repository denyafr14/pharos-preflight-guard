// Rule: per-transaction gas-price ceiling.
//
// The effective gas price is the tx's declared price when present, else the
// network fee data from simulation. This is the off-chain half of the
// ceiling; the adapter enforces the same ceiling again at encode time
// (src/sponsored/adapter.js), because the price can move after this check.

export const gasPriceCapRule = {
  name: 'gasPriceCap',
  description: 'Effective gas price must be <= maxGasPriceWei.',
  check(ctx) {
    if (ctx.effectiveGasPrice != null && ctx.effectiveGasPrice > BigInt(ctx.policy.maxGasPriceWei)) {
      return ['GAS_PRICE_TOO_HIGH'];
    }
    return [];
  },
};
