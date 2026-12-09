// Quota tracker — persistent daily usage accounting for the sponsor.
//
// State is a small JSON file (default ./.preflight-state.json). It is
// deliberately boring: { date: 'YYYY-MM-DD' (UTC), global: {gas, costWei},
// senders: { address: {gas, costWei} } }. On a new UTC day the counters
// reset. No private keys, no tx data — only aggregate gas/cost numbers.

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { normaliseAddress } from './addresses.js';

export function utcDateString(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function emptyState(date) {
  return { date, global: { gas: '0', costWei: '0' }, senders: {}, monitor: { lastBlock: null } };
}

/** The monitor cursor is not quota, so a malformed value must never
 *  fail the quota load — coerce it to "no cursor" instead. */
function validMonitor(raw) {
  const n = raw && typeof raw === 'object' ? raw.lastBlock : null;
  return { lastBlock: Number.isInteger(n) && n >= 0 ? n : null };
}

/** Thrown when the persisted quota state cannot be trusted. Fail closed:
 *  silently starting from zero would hand the attacker a fresh daily quota. */
export class QuotaStateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuotaStateError';
  }
}

/**
 * Cross-process lock for one state file: `<stateFile>.lock`, created with
 * O_EXCL and holding the holder's pid.
 *
 * Behaviour (deliberate, and tested in test/audit-remaining.test.js):
 *   - contended lock: wait up to LOCK_WAIT_MS (~2 s), then FAIL LOUDLY
 *     with a QuotaStateError. Never silently record on top of another
 *     process's read-modify-write — that is exactly how updates get lost.
 *   - stale lock: the holder pid is dead (or the file is unreadable /
 *     unparseable AND old) → the lock is stolen (unlinked) and recording
 *     proceeds. A crash can leave a lock file behind; the pid check is
 *     what makes that safe to recover from. An unparseable lock younger
 *     than LOCK_FRESH_MS is NOT stolen — it is a lock whose holder has
 *     created the file but not finished writing its pid yet, and
 *     stealing it would let two processes hold the "lock" at once.
 *   - re-entrant within one tracker instance (record() -> refresh() ->
 *     load() -> save() on a day rollover): the same instance re-acquiring
 *     is a no-op counted by depth, so nested calls cannot deadlock.
 *   - the lock is per PROCESS (pid-based). Two trackers in one process
 *     must still not record concurrently — they serialise through the
 *     same lock file; sequential use works.
 *   - one process per state file remains the recommended deployment
 *     (see README); the lock exists so a second process fails loudly
 *     instead of corrupting the accounting.
 */
const LOCK_WAIT_MS = 2000;
const LOCK_POLL_MS = 50;
/** A lock file younger than this with no readable pid is being created
 *  right now, not stale — wait it out instead of stealing it. Must stay
 *  LONGER than LOCK_WAIT_MS: otherwise a fresh lock would be stolen
 *  before the wait deadline expires, and two processes could hold the
 *  "lock" at once. A crashed empty lock is therefore only stolen by a
 *  LATER attempt (once it is older than this), never inside the first
 *  2 s wait — that attempt fails loudly instead, which is the safe
 *  outcome for a lock whose holder cannot be identified. */
const LOCK_FRESH_MS = 3000;

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Atomics.wait unavailable (should not happen on Node) — fall back
    // to a short busy wait so the retry loop still terminates.
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* busy wait */
    }
  }
}

/** Pid recorded in a lock file, or null when the file is missing /
 *  unreadable / unparseable (treated as stale, never as a live holder). */
function lockHolderPid(lockPath) {
  try {
    const pid = Number(readFileSync(lockPath, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = a live process we may not signal; ESRCH = dead.
    return err?.code === 'EPERM';
  }
}

export class QuotaTracker {
  constructor(stateFile) {
    this.stateFile = stateFile;
    this._lockDepth = 0; // re-entrancy counter for acquireLock/releaseLock
    this.state = this.load();
  }

  acquireLock() {
    if (!this.stateFile) return; // in-memory tracker: nothing to guard
    if (this._lockDepth > 0) {
      this._lockDepth += 1; // re-entrant: same instance, nested call
      return;
    }
    const lockPath = `${this.stateFile}.lock`;
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        // One call: create exclusively AND write the pid. A separate
        // open-then-write leaves a window where the file exists but is
        // still empty — see the LOCK_FRESH_MS handling below.
        writeFileSync(lockPath, `${process.pid}\n`, { flag: 'wx' });
        this._lockDepth = 1;
        return;
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
      }
      const holder = lockHolderPid(lockPath);
      if (holder != null) {
        if (!pidAlive(holder)) {
          // Stale lock (dead holder) — steal it and retry now.
          try {
            unlinkSync(lockPath);
          } catch {
            // Lost the race to another stealer; loop retries.
          }
          continue;
        }
      } else {
        // No parseable pid: either the holder created the file a moment
        // ago and has not finished writing its pid (fresh — wait it out),
        // or garbage from a crashed write (old — steal it). The mtime
        // tells them apart.
        let ageMs = Infinity;
        try {
          ageMs = Date.now() - statSync(lockPath).mtimeMs;
        } catch {
          continue; // file vanished; loop retries the create
        }
        if (ageMs > LOCK_FRESH_MS) {
          try {
            unlinkSync(lockPath);
          } catch {
            // Lost the race to another stealer; loop retries.
          }
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new QuotaStateError(
          `quota state file ${this.stateFile} is locked by process ${holder ?? 'unknown'}; ` +
            'refusing to record rather than lose an update. Wait for the other process to finish, ' +
            `or — only if that process is dead — remove ${lockPath} (a stale lock is stolen automatically).`,
        );
      }
      sleepSync(LOCK_POLL_MS);
    }
  }

  releaseLock() {
    if (!this.stateFile || this._lockDepth === 0) return;
    this._lockDepth -= 1;
    if (this._lockDepth > 0) return;
    const lockPath = `${this.stateFile}.lock`;
    try {
      // Only remove the lock if it is still ours — a steal race could
      // otherwise delete another process's fresh lock.
      if (lockHolderPid(lockPath) === process.pid) unlinkSync(lockPath);
    } catch {
      // Already gone (stolen / removed) — nothing to release.
    }
  }

  /** Run fn while holding the state-file lock (re-entrant per instance). */
  withLock(fn) {
    this.acquireLock();
    try {
      return fn();
    } finally {
      this.releaseLock();
    }
  }

  /**
   * Read the state from disk.
   *  - no file yet            -> fresh empty state (first run)
   *  - unreadable / corrupt   -> THROW QuotaStateError (never reset quietly)
   *  - file from a past UTC day -> fresh state, persisted
   */
  load() {
    if (!this.stateFile || !existsSync(this.stateFile)) return emptyState(utcDateString());
    let parsed;
    try {
      const raw = readFileSync(this.stateFile, 'utf8');
      // A zero-byte file is what a crashed first write leaves behind.
      parsed = raw.trim() === '' ? null : JSON.parse(raw);
    } catch (err) {
      throw new QuotaStateError(
        `quota state file ${this.stateFile} is unreadable or corrupt (${err.message}); ` +
          'refusing to continue with a reset quota. Inspect or move the file aside to start a new day from zero.',
      );
    }
    if (parsed === null) return emptyState(utcDateString());
    if (!parsed || typeof parsed !== 'object' || typeof parsed.date !== 'string' || !parsed.global || !parsed.senders) {
      throw new QuotaStateError(
        `quota state file ${this.stateFile} has an unexpected shape; refusing to continue with a reset quota.`,
      );
    }
    // State files written before the monitor cursor existed have no
    // `monitor` key — default it, do not reject the file.
    parsed.monitor = validMonitor(parsed.monitor);
    if (parsed.date !== utcDateString()) {
      const fresh = emptyState(utcDateString());
      // Day rollover resets QUOTA counters, not the monitor cursor: the
      // blocks the monitor already scanned stay scanned.
      fresh.monitor = parsed.monitor;
      this.state = fresh;
      this.save();
      return fresh;
    }
    return parsed;
  }

  /** Re-sync with disk (other processes) and roll the UTC day over. Called
   *  before every read and write so a long-running monitor never keeps
   *  yesterday's counters and two processes do not overwrite each other
   *  from stale copies. */
  refresh() {
    if (this.stateFile) {
      this.state = this.load();
    } else if (this.state.date !== utcDateString()) {
      this.state = emptyState(utcDateString());
    }
    return this.state;
  }

  /** Atomic write: temp file in the same directory, then rename, so a crash
   *  never leaves a half-written (corrupt) state file. The write runs
   *  under the state-file lock (see acquireLock) so two processes cannot
   *  interleave read-modify-write cycles and lose an update. */
  save() {
    if (!this.stateFile) return;
    this.withLock(() => {
      mkdirSync(dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
      renameSync(tmp, this.stateFile);
    });
  }

  /** Last block the monitor fully scanned, or null if it never ran.
   *  Persisted in the state file so a restart resumes after this block
   *  instead of jumping to "latest" and skipping the downtime blocks.
   *  The cursor survives the UTC-day quota rollover (see load()). */
  lastScannedBlock() {
    this.refresh();
    return this.state.monitor?.lastBlock ?? null;
  }

  /** Advance the monitor cursor. Only moves forward: a cursor ahead of
   *  the chain (reorg, clock skew) is never moved backwards, because
   *  re-scanning blocks would record their txs a second time. Runs under
   *  the state-file lock: it is a read-modify-write like record(). */
  setLastScannedBlock(blockNumber) {
    const n = Number(blockNumber);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`setLastScannedBlock: expected a non-negative integer block number, got: ${blockNumber}`);
    }
    return this.withLock(() => {
      this.refresh();
      const current = this.state.monitor?.lastBlock ?? null;
      if (current != null && n <= current) return this.state.monitor.lastBlock;
      this.state.monitor = { lastBlock: n };
      this.save();
      return n;
    });
  }

  /** Usage numbers for one sender, in the shape evaluatePolicy() expects. */
  usageFor(sender) {
    this.refresh();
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
   *  CLI itself just sent — never for a merely simulated one. The whole
   *  read-modify-write runs under the state-file lock (see acquireLock),
   *  so concurrent recorders cannot lose each other's update. */
  record(sender, gasUsed, costWei) {
    return this.withLock(() => {
      this.refresh();
      const key = normaliseAddress(sender);
      const s = this.state.senders[key] ?? { gas: '0', costWei: '0' };
      s.gas = (BigInt(s.gas) + BigInt(gasUsed)).toString();
      s.costWei = (BigInt(s.costWei) + BigInt(costWei)).toString();
      this.state.senders[key] = s;
      this.state.global.gas = (BigInt(this.state.global.gas) + BigInt(gasUsed)).toString();
      this.state.global.costWei = (BigInt(this.state.global.costWei) + BigInt(costWei)).toString();
      this.save();
      return this.usageFor(sender);
    });
  }

  summary() {
    this.refresh();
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
