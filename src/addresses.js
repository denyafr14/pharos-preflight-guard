// Address helpers — shared by the policy engine, the rule modules and the
// quota tracker. One definition, so "is this the same address?" can never
// disagree between two modules.

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** True for a well-formed 20-byte hex address (checksummed or not). */
export function isAddress(addr) {
  return typeof addr === 'string' && ADDRESS_RE.test(addr);
}

/** Normalise an address for comparison (lowercase, no checksum games). */
export function normaliseAddress(addr) {
  return typeof addr === 'string' ? addr.toLowerCase() : addr;
}
