// On-chain monitor — polls Atlantic Testnet for sponsored transactions
// touching the sponsor / sender, and records their real quota cost.
//
// Polling, not websockets: the public Atlantic RPC is rate-limited
// (500 calls / 5 min) and WSS is not guaranteed from this environment.
// Each poll: getBlockNumber → fetch any new blocks → for each tx in those
// blocks, keep the ones where `from` is a watched sender OR `to` is the
// sponsor address, then fetch the receipt for gasUsed and record it in
// the QuotaTracker. A tx is counted as "sponsored" for reporting if it is
// type 0x53 (isSponsoredTx) OR its `to` is the sponsor address; until the
// 0x53 adapter lands, most Atlantic sponsored txs will match via the
// sponsor address, which is why the sponsor address matters in config.
//
// Never sends a transaction. Never needs a private key.

import { isSponsoredTx } from './sponsored/adapter.js';
import { headroomBreached } from './quota.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Log a warning for every watched sender whose usage has eaten into the
 * quota headroom reserve (see src/quota.js headroomBreached). This is a
 * WARNING, not enforcement: by the time the monitor sees a tx, it is
 * already on-chain. The on-chain sponsor is the only atomic guard; the
 * headroom reserve in preflight only narrows the window (see README
 * "Known limitations").
 */
export function warnHeadroom({ policy, quotaHeadroom, tracker, watchedSenders, log = console.log }) {
  if (!policy || !tracker || !quotaHeadroom) return [];
  const all = [];
  for (const sender of watchedSenders) {
    const breaches = headroomBreached(policy, tracker.usageFor(sender), quotaHeadroom);
    for (const b of breaches) {
      log(
        `WARNING quota headroom breached: sender=${sender} scope=${b.scope} ` +
          `used=${b.used} cap=${b.cap} remaining=${b.remaining} ` +
          `(reserve ${Math.round(quotaHeadroom * 100)}% — preflight will now DENY new txs for this scope)`,
      );
      all.push({ sender, ...b });
    }
  }
  return all;
}

export async function pollOnce(provider, { sponsorAddress, watchedSenders, tracker, fromBlock, onTx }) {
  const latest = await provider.getBlockNumber();
  // Resume point: an explicit --from-block wins, else the persisted
  // cursor (last fully scanned block + 1), else "latest" (first run).
  // Starting from the cursor — not from latest — is what makes downtime
  // blocks get scanned on restart instead of skipped.
  const cursor = tracker?.lastScannedBlock?.() ?? null;
  const start = fromBlock ?? (cursor != null ? cursor + 1 : latest);
  const found = [];
  for (let n = start; n <= latest; n++) {
    const block = await provider.getBlock(n, true);
    if (block?.transactions) {
      for (const tx of block.transactions) {
        const from = (tx.from ?? '').toLowerCase();
        const to = (tx.to ?? '').toLowerCase();
        const isWatchedSender = watchedSenders.some((s) => s.toLowerCase() === from);
        const isSponsorTarget = sponsorAddress && to === sponsorAddress.toLowerCase();
        if (!isWatchedSender && !isSponsorTarget) continue;
        // "Sponsored" is a property of the tx, not of the sender: type
        // 0x53, or a call to the sponsor itself. A watched sender's plain
        // type-2 tx is paid by the sender, not the sponsor — recording it
        // would inflate the sponsor's quota usage. Such txs are still
        // reported in `found` (sponsored: false) for visibility.
        const sponsored = isSponsoredTx(tx) || Boolean(isSponsorTarget);
        let receipt = null;
        let gasUsed = null;
        let costWei = null;
        try {
          receipt = await provider.getTransactionReceipt(tx.hash);
          if (receipt) {
            gasUsed = receipt.gasUsed;
            const price = tx.gasPrice ?? tx.maxFeePerGas ?? 0n;
            costWei = gasUsed * BigInt(price);
            if (tracker && sponsored) tracker.record(tx.from, gasUsed, costWei);
          }
        } catch {
          // Receipt unavailable (tx still pending in the block fetch, or RPC
          // hiccup) — report the tx, record nothing.
        }
        const entry = {
          blockNumber: n,
          hash: tx.hash,
          from: tx.from,
          to: tx.to,
          type: tx.type,
          sponsored,
          gasUsed: gasUsed?.toString() ?? null,
          costWei: costWei?.toString() ?? null,
          status: receipt?.status ?? null,
        };
        found.push(entry);
        if (onTx) onTx(entry);
      }
    }
    // Advance the cursor per block, AFTER that block is fully processed:
    // if the poll dies mid-range the cursor sits at the last complete
    // block, so the restart resumes after it instead of re-recording the
    // txs of a half-scanned block a second time.
    if (tracker) tracker.setLastScannedBlock(n);
  }
  return { latestBlock: latest, found };
}

export async function monitorLoop(provider, opts, { intervalMs = 15000, maxPolls = Infinity, log = console.log } = {}) {
  let fromBlock = opts.fromBlock;
  let polls = 0;
  while (polls < maxPolls) {
    polls += 1;
    try {
      const { latestBlock, found } = await pollOnce(provider, {
        ...opts,
        fromBlock,
        onTx: (e) => {
          log(
            `[block ${e.blockNumber}] ${e.sponsored ? 'SPONSORED' : 'watched'} ${e.hash} ` +
              `from=${e.from} to=${e.to ?? '-'} type=${e.type} ` +
              `gasUsed=${e.gasUsed ?? '?'} costWei=${e.costWei ?? '?'} status=${e.status ?? '?'}`,
          );
        },
      });
      log(`poll #${polls}: latest block ${latestBlock}, ${found.length} watched tx(s) in range`);
      // Headroom check after every poll: a breach means preflight will
      // DENY new txs for that scope until the UTC-day reset. The monitor
      // cannot undo txs that already landed — it can only shout.
      warnHeadroom({
        policy: opts.policy,
        quotaHeadroom: opts.quotaHeadroom,
        tracker: opts.tracker,
        watchedSenders: opts.watchedSenders ?? [],
        log,
      });
      fromBlock = latestBlock + 1;
    } catch (err) {
      // A failed poll (rate limit, transient RPC error) must not kill the
      // monitor — log it and retry on the next interval.
      log(`poll #${polls} failed: ${err?.message ?? err}`);
    }
    if (polls >= maxPolls) break;
    await sleep(intervalMs);
  }
  return { polls };
}
