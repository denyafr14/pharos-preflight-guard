// Rule: sender / target allowlist + target blocklist.
//
// Fails closed: an empty allowlist approves nobody. A target that is both
// allowlisted and blocklisted is denied (blocklist wins).

import { isAddress, normaliseAddress } from '../addresses.js';

export const allowlistRule = {
  name: 'allowlist',
  description:
    'Sender must be on allowedSenders; target must be on allowedTargets and not on blockedTargets.',
  check(ctx) {
    const reasons = [];
    const { policy, tx } = ctx;
    if (isAddress(tx.from) && !policy.allowedSenders.includes(normaliseAddress(tx.from))) {
      reasons.push('SENDER_NOT_ALLOWLISTED');
    }
    if (isAddress(tx.to)) {
      const to = normaliseAddress(tx.to);
      if (policy.blockedTargets.includes(to)) reasons.push('TARGET_BLOCKLISTED');
      if (!policy.allowedTargets.includes(to)) reasons.push('TARGET_NOT_ALLOWLISTED');
    }
    return reasons;
  },
};
