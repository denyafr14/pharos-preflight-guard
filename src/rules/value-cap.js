// Rule: per-transaction native-value ceiling.
//
// Sponsored txs move no native value by default (maxValueWei 0 in the
// example config); raise the cap in config if a use case needs value.

export const valueCapRule = {
  name: 'valueCap',
  description: 'Native value moved by the tx must be <= maxValueWei.',
  check(ctx) {
    const valueWei = ctx.tx.valueWei != null ? BigInt(ctx.tx.valueWei) : 0n;
    if (valueWei > BigInt(ctx.policy.maxValueWei)) return ['VALUE_TOO_HIGH'];
    return [];
  },
};
