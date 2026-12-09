// Quota tracker — persistent daily usage accounting for the sponsor.
//
// State is a small JSON file (default ./.preflight-state.json). It is
// deliberately boring: { date: 'YYYY-MM-DD' (UTC), global: {gas, costWei},
// senders: { address: {gas, costWei} } }. On a new UTC day the counters
// reset. No private keys, no tx data — only aggregate gas/cost numbers.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { normaliseAddress } from './addresses.js';

export function utcDateString(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function emptyState(date) {
  return { date, global: { gas: '0', costWei: '0' }, senders: {} };
}

export class QuotaTracker {
  constructor(stateFile) {
    this.stateFile = stateFile;
    this.state = this.load();
  }

  load() {
    try {
      if (!this.stateFile || !existsSync(this.stateFile)) return emptyState(utcDateString());
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !parsed.date) return emptyState(utcDateString());
      // New UTC day → fresh counters, and persist the reset immediately.
      if (parsed.date !== utcDateString()) {
        const fresh = emptyState(utcDateString());
        this.state = fresh;
        this.save();
        return fresh;
      }
      parsed.global ??= { gas: '0', costWei: '0' };
      parsed.senders ??= {};
      return parsed;
    } catch {
      // Corrupt state file: start clean rather than crash the CLI.
      // (The file is re-written on the next record().)
      return emptyState(utcDateString());
    }
  }

  save() {
    if (!this.stateFile) return;
    mkdirSync(dirname(this.stateFile), { recursive: true });
    writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
  }

  /** Usage numbers for one sender, in the shape evaluatePolicy() expects. */
  usageFor(sender) {
    const s = this.state.senders[normaliseAddress(sender)] ?? { gas: '0', costWei: '0' };
    return {
      senderGasUsed: BigInt(s.gas),
      senderCostWeiUsed: BigInt(s.costWei),
      globalGasUsed: BigInt(this.state.global.gas),
      globalCostWeiUsed: BigInt(this.state.global.costWei),
    };
  }

  /** Remaining quota (gas + cost) for one sender and globally. */
  remainingFor(policy, sender) {
    const u = this.usageFor(sender);
    return {
      senderGasRemaining: BigInt(policy.perSenderDailyGasCap) - u.senderGasUsed,
      senderCostWeiRemaining: BigInt(policy.perSenderDailyCostCapWei) - u.senderCostWeiUsed,
      globalGasRemaining: BigInt(policy.globalDailyGasCap) - u.globalGasUsed,
      globalCostWeiRemaining: BigInt(policy.globalDailyCostCapWei) - u.globalCostWeiUsed,
    };
  }

  /** Record a sponsored tx's actual on-chain cost. Call only for txs that
   *  were actually included on-chain (monitor), or for a sponsored tx the
   *  CLI itself just sent — never for a merely simulated one. */
  record(sender, gasUsed, costWei) {
    const key = normaliseAddress(sender);
    const s = this.state.senders[key] ?? { gas: '0', costWei: '0' };
    s.gas = (BigInt(s.gas) + BigInt(gasUsed)).toString();
    s.costWei = (BigInt(s.costWei) + BigInt(costWei)).toString();
    this.state.senders[key] = s;
    this.state.global.gas = (BigInt(this.state.global.gas) + BigInt(gasUsed)).toString();
    this.state.global.costWei = (BigInt(this.state.global.costWei) + BigInt(costWei)).toString();
    this.save();
    return this.usageFor(sender);
  }

  summary() {
    return {
      date: this.state.date,
      global: { ...this.state.global },
      senders: { ...this.state.senders },
    };
  }
}

/**
 * Which daily caps have already eaten into the headroom reserve?
 *
 * Pure helper for the monitor: given a policy and current usage, returns
 * one entry per cap whose remaining quota is at or below
 * headroom * cap (i.e. usage >= (1 - headroom) * cap). An empty array
 * means every cap still has more than the reserve left. headroom is a
 * fraction in [0, 1); 0 means "no reserve", so nothing ever breaches.
 */
export function headroomBreached(policy, usage, headroom) {
  if (!headroom || headroom <= 0) return [];
  const breaches = [];
  const checks = [
    ['senderGas', usage.senderGasUsed, policy.perSenderDailyGasCap],
    ['senderCost', usage.senderCostWeiUsed, policy.perSenderDailyCostCapWei],
    ['globalGas', usage.globalGasUsed, policy.globalDailyGasCap],
    ['globalCost', usage.globalCostWeiUsed, policy.globalDailyCostCapWei],
  ];
  for (const [scope, usedRaw, capRaw] of checks) {
    const used = BigInt(usedRaw ?? 0);
    const cap = BigInt(capRaw);
    if (cap <= 0n) continue;
    const bps = BigInt(Math.round(Number(headroom) * 10000));
    const threshold = (cap * (10000n - bps)) / 10000n; // usage at which the reserve starts
    if (used >= threshold) {
      breaches.push({ scope, used: used.toString(), cap: cap.toString(), remaining: (cap - used).toString() });
    }
  }
  return breaches;
}
