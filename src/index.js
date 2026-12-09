// Public API of Preflight Guard. Import from the package root:
//   import { loadConfig, preflightCheck, evaluatePolicy } from 'preflight-guard';
// Anything not exported here is internal and may change.

export { loadConfig, parseTxJson } from './config.js';
export { evaluatePolicy, loadPolicy, defaultPolicy, validatePolicy, applyHeadroom, REASONS } from './policy.js';
export { preflightCheck, verifyBeforeSign, encodeParams } from './preflight.js';
export { simulateTx, applyEstimateBuffer, formatCost } from './simulator.js';
export { QuotaTracker, QuotaStateError, headroomBreached } from './quota.js';
export { pollOnce, monitorLoop } from './monitor.js';
export { RULES, RULE_NAMES, resolveRules, defaultRules, validateCustomRules } from './rules/index.js';
export {
  buildPaymentContext,
  checkWillPay,
  willPayCalldata,
  signSponsoredTransaction,
  encodeSponsoredTx,
  decodeSponsoredTransaction,
  isSponsoredTx,
} from './sponsored/adapter.js';
