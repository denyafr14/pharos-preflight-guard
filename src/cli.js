#!/usr/bin/env node
// Preflight Guard / Monitor (CLI) — Pharos "Build Gasless on Pharos" challenge.
//   check      simulate + policy-check a tx JSON, print ALLOW/DENY + reasons
//   monitor    poll Atlantic Testnet for sponsored/watched txs, record quota
//   boundaries run the off-chain boundary test suite (policy decisions)
//
// Configuration is REQUIRED: copy config.example.json to config.json (or
// pass --config, or set the env vars in .env.example). The loader validates
// everything at startup and fails with a clear error naming the missing
// key — there are no hardcoded chain / sponsor / cap defaults in src/.
//
// This CLI never sends a transaction and never needs a private key.
// Sponsored-tx signing/encoding lives in src/sponsored/adapter.js,
// implemented from the official starter kit (see SPEC.md); signing needs
// a caller-supplied signer wallet and is never invoked by this CLI.
// The sign-time hook is src/preflight.js verifyBeforeSign().

import { readFileSync, existsSync } from 'node:fs';
import { JsonRpcProvider } from 'ethers';
import { evaluatePolicy } from './policy.js';
import { QuotaTracker } from './quota.js';
import { formatCost } from './simulator.js';
import { pollOnce, monitorLoop } from './monitor.js';
import { loadConfig, parseTxJson } from './config.js';
import { adapterStatus, SponsoredTxNotImplemented } from './sponsored/adapter.js';
import { runBoundaries } from './boundaries.js';
import { preflightCheck } from './preflight.js';

const USAGE = `preflight-guard — simulate, policy-check and monitor Pharos sponsored txs

Usage:
  preflight-guard check --tx <file.json> [--config <file.json>] [--offline] [--no-recheck] [--show-adapter]
  preflight-guard monitor [--config <file.json>] [--sender <0x...>] [--once] [--interval-ms <n>] [--from-block <n>] [--max-polls <n>]
  preflight-guard boundaries [--config <file.json>]

Config: copy config.example.json to config.json first (or pass --config).
Every network value (chainId, rpcUrl, token symbol, sponsor addresses,
caps, estimate buffer, poll interval, quota headroom, rules) comes from
that file or env vars — see README 'Configuration'.

Examples:
  node src/cli.js check --tx examples/tx-allowed.json --config config.example.json
  node src/cli.js check --tx examples/tx-denied-gas-cap.json --offline --config config.example.json
  node src/cli.js monitor --once --config config.example.json
  node src/cli.js boundaries
`;

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) opts[key] = true;
      else {
        opts[key] = next;
        i++;
      }
    } else if (!opts._) {
      opts._ = a;
    }
  }
  return opts;
}

function fail(msg) {
  console.error(`error: ${msg}\n\n${USAGE}`);
  process.exitCode = 2;
}

function printDecision(result, tx, config) {
  console.log(`decision: ${result.decision}`);
  console.log(`from:     ${tx.from}`);
  console.log(`to:       ${tx.to}`);
  console.log(`reasons:  ${result.reasons.length ? result.reasons.join(', ') : '(none)'}`);
  console.log(`rules:    ${result.rules?.join(', ') ?? '(none)'}`);
  console.log(`est. gas: ${result.estimatedGas}${result.simulation?.estimateBuffer != null ? ` (buffered ${result.simulation.estimateBuffer}x)` : ''}`);
  console.log(`est. cost: ${result.estimatedCostWei} wei (${formatCost(result.estimatedCostWei, config.tokenSymbol)})`);
  if (result.revertReason) console.log(`revert:   ${result.revertReason}`);
  if (result.encode) {
    console.log(
      `encode:   gasLimit=${result.encode.gasLimit ?? '?'} ` +
        `maxFeePerGas=${result.encode.maxFeePerGas} wei (ceiling ${result.encode.ceiling} wei)`,
    );
  }
  if (result.willPay) {
    console.log(
      `willPay:  ${result.willPay.checked ? String(result.willPay.ok) : 'not checked'}` +
        (result.willPay.error ? ` (${result.willPay.error})` : ''),
    );
  }
  if (result.rechecked) {
    console.log(`recheck:  ${result.recheckChanged ? 'CHANGED — aborted (see reasons)' : 'unchanged'}`);
  }
  console.log(
    `quota after: sender gas ${result.quotaAfter.senderGas}, ` +
      `sender cost ${result.quotaAfter.senderCostWei} wei, ` +
      `global gas ${result.quotaAfter.globalGas}, ` +
      `global cost ${result.quotaAfter.globalCostWei} wei`,
  );
}

async function cmdCheck(opts) {
  if (!opts.tx) return fail('--tx <file.json> is required for check');
  if (!existsSync(opts.tx)) return fail(`tx file not found: ${opts.tx}`);
  const tx = parseTxJson(readFileSync(opts.tx, 'utf8'));
  const config = loadConfig({ configPath: opts.config });
  const tracker = new QuotaTracker(config.stateFile);

  if (opts.offline) {
    console.log('mode: offline (no RPC simulation — policy runs on declared gasLimit, no re-check)');
    const usage = tracker.usageFor(tx.from);
    const result = evaluatePolicy(config.policy, tx, {}, usage, {
      rules: config.rules,
      quotaHeadroom: config.quotaHeadroom,
    });
    printDecision({ ...result, simulation: {}, encode: null, willPay: { checked: false, ok: null, error: null }, rechecked: false }, tx, config);
    if (opts['show-adapter']) console.log('adapter:', JSON.stringify(adapterStatus(config), null, 2));
    process.exitCode = result.decision === 'ALLOW' ? 0 : 1;
    return;
  }

  const provider = new JsonRpcProvider(config.rpcUrl, config.chainId);
  try {
    const chainId = await provider.getNetwork().then((n) => Number(n.chainId));
    if (chainId !== config.chainId) {
      console.log(`warning: RPC chainId ${chainId} != configured ${config.chainId}`);
    }
  } catch (err) {
    console.log(`simulation: RPC unavailable (${err?.message ?? err}) — check cannot run online; use --offline for a policy-only decision`);
    process.exitCode = 2;
    return;
  }

  let result;
  try {
    result = await preflightCheck({
      provider,
      tx,
      config,
      tracker,
      recheck: !opts['no-recheck'],
    });
  } catch (err) {
    console.log(`simulation: failed (${err?.message ?? err}) — check cannot run online; use --offline for a policy-only decision`);
    process.exitCode = 2;
    return;
  }
  const sim = result.simulation;
  console.log(
    `simulation: available=${sim.available} ` +
      `estimatedGas=${sim.estimatedGas ?? 'n/a'} ` +
      `sizedGasLimit=${sim.sizedGasLimit ?? 'n/a'} (buffer ${sim.estimateBuffer}x) ` +
      `gasPrice=${sim.gasPriceWei ?? 'n/a'} ` +
      `reverted=${sim.reverted}` +
      (sim.revertReason ? ` (${sim.revertReason})` : '') +
      (sim.error && !sim.available ? ` error=${sim.error}` : ''),
  );
  printDecision(result, tx, config);
  if (opts['show-adapter']) console.log('adapter:', JSON.stringify(adapterStatus(config), null, 2));
  // Exit code: 0 = ALLOW, 1 = DENY (so CI / scripts can gate on it).
  process.exitCode = result.decision === 'ALLOW' ? 0 : 1;
}

async function cmdMonitor(opts) {
  const config = loadConfig({ configPath: opts.config });
  const tracker = new QuotaTracker(config.stateFile);
  const senders = [];
  if (opts.sender) senders.push(opts.sender);
  if (process.env.WATCH_SENDER) senders.push(process.env.WATCH_SENDER);
  if (config.policy.allowedSenders.length) senders.push(...config.policy.allowedSenders);
  const provider = new JsonRpcProvider(config.rpcUrl, config.chainId);
  console.log(`monitor: chain ${config.chainId} via ${config.rpcUrl}`);
  console.log(`monitor: sponsor=${config.sponsorAddress ?? '(not set — watching senders only)'}`);
  console.log(`monitor: senders=${senders.length ? senders.join(', ') : '(none configured)'}`);
  console.log(`monitor: poll interval=${opts['interval-ms'] ?? config.pollIntervalMs} ms, quota headroom=${Math.round(config.quotaHeadroom * 100)}%`);
  console.log(`monitor: state=${config.stateFile}`);
  try {
    const network = await provider.getNetwork();
    console.log(`monitor: connected, RPC chainId=${Number(network.chainId)}, latest block=${await provider.getBlockNumber()}`);
  } catch (err) {
    console.log(`monitor: WARNING — RPC check failed (${err?.message ?? err}); polling will retry`);
  }
  const monitorOpts = {
    sponsorAddress: config.sponsorAddress,
    watchedSenders: [...new Set(senders)],
    tracker,
    policy: config.policy,
    quotaHeadroom: config.quotaHeadroom,
    fromBlock: opts['from-block'] != null ? Number(opts['from-block']) : undefined,
  };
  if (opts.once) {
    const { latestBlock, found } = await pollOnce(provider, monitorOpts);
    console.log(`monitor: once — latest block ${latestBlock}, ${found.length} watched tx(s)`);
    console.log('quota state:', JSON.stringify(tracker.summary(), null, 2));
    return;
  }
  await monitorLoop(provider, monitorOpts, {
    intervalMs: Number(opts['interval-ms'] ?? config.pollIntervalMs),
    maxPolls: opts['max-polls'] != null ? Number(opts['max-polls']) : Infinity,
  });
}

async function cmdBoundaries(opts) {
  // The boundary suite runs against the documented example policy
  // (config.example.json) unless --config names another file, so the
  // allowlist cases B2/B3 are meaningful regardless of local config.
  const { passed, failed, results } = opts.config
    ? runBoundaries(loadConfig({ configPath: opts.config }).policy)
    : runBoundaries();
  for (const r of results) {
    console.log(`${r.passed ? 'PASS' : 'FAIL'}  ${r.name} — ${r.detail}`);
  }
  console.log(`\nboundaries: ${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const opts = parseArgs(rest);
  try {
    if (cmd === 'check') await cmdCheck(opts);
    else if (cmd === 'monitor') await cmdMonitor(opts);
    else if (cmd === 'boundaries') await cmdBoundaries(opts);
    else {
      console.log(USAGE);
      process.exitCode = cmd ? 2 : 0;
    }
  } catch (err) {
    if (err instanceof SponsoredTxNotImplemented) {
      console.error(`blocked on Quickstart: ${err.message}`);
    } else {
      console.error(`error: ${err?.message ?? err}`);
    }
    process.exitCode = 2;
  }
}

main();
