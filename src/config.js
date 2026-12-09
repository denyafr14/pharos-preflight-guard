// Config loading — one place where env vars, config.json and defaults meet.
//
// Precedence: CLI flags > environment variables > config file > defaults.
//
// There are NO network-specific defaults in this file: chainId, rpcUrl,
// token symbol, sponsor addresses and every cap must come from the config
// file or the environment, and are validated at startup with a clear
// error naming the missing key and where to set it. The only built-in
// defaults are protocol-generic ones (the guide's 1.20x estimate buffer,
// a 15 s poll interval, zero quota headroom) and they are all overridable.
// A documented example for Pharos Atlantic Testnet lives in
// config.example.json — copy it to config.json and edit the addresses.
//
// No private keys are ever read here: this tool simulates and monitors
// only. Test-account private keys, if the Quickstart ever requires sending
// a sponsored tx, belong in the operator's shell env / wallet, never in
// this repo. See .env.example.

import { readFileSync, existsSync } from 'node:fs';
import { loadPolicy } from './policy.js';
import { validateRuleNames, validateCustomRules, RULE_NAMES } from './rules/index.js';
import { isAddress } from './addresses.js';

/** Guide's gas sizing: ceil(eth_estimateGas * 1.20). Overridable via config. */
export const DEFAULT_ESTIMATE_BUFFER = 1.2;
/** Generic poll interval for the monitor. Overridable via config / --interval-ms. */
export const DEFAULT_POLL_INTERVAL_MS = 15000;
/** No headroom reserve by default; set quotaHeadroom in config to reserve some. */
export const DEFAULT_QUOTA_HEADROOM = 0;

const KNOWN_KEYS = new Set([
  'chainId',
  'rpcUrl',
  'explorer',
  'tokenSymbol',
  'sponsorAddress',
  'challengeSponsorAddress',
  'willPayAddress',
  'targetedSponsorAddress',
  'sponsorRegistryAddress',
  'referenceAppAddress',
  'stateFile',
  'estimateBuffer',
  'pollIntervalMs',
  'quotaHeadroom',
  'rules',
  'policy',
]);

const ADDRESS_KEYS = [
  ['sponsorAddress', 'SPONSOR_ADDRESS'],
  ['willPayAddress', 'WILLPAY_ADDRESS'],
  ['targetedSponsorAddress', 'TARGETED_SPONSOR_ADDRESS'],
  ['sponsorRegistryAddress', 'SPONSOR_REGISTRY_ADDRESS'],
  ['referenceAppAddress', 'REFERENCE_APP_ADDRESS'],
];

function cfgErr(msg) {
  return new Error(`config error: ${msg}`);
}

function pick(overrides, envName, file, key, fallback) {
  if (overrides[key] !== undefined) return overrides[key];
  if (envName && process.env[envName] !== undefined && process.env[envName] !== '') {
    return process.env[envName];
  }
  if (file[key] !== undefined) return file[key];
  return fallback;
}

function requireAddress(value, key, envName) {
  if (value == null || value === '') return null;
  if (!isAddress(value)) {
    throw cfgErr(
      `${key} is not a valid address: ${value} (set ${key} in the config file or ${envName} env var)`,
    );
  }
  return value;
}

/**
 * Load and validate the full configuration.
 *
 * Required (config file or env var, else a clear startup error):
 *   chainId (PHAROS_CHAIN_ID), rpcUrl (PHAROS_RPC_URL),
 *   tokenSymbol (PHAROS_TOKEN_SYMBOL).
 * Optional: explorer, sponsor/willPay/registry/reference-app addresses,
 *   stateFile, estimateBuffer (> 1, default 1.20), pollIntervalMs (>= 1000 ms,
 *   default 15000), quotaHeadroom (0..1, default 0), rules (array of known
 *   rule names, default = all rules in canonical order), policy (see
 *   src/policy.js — fail-closed defaults, every cap must be set in config).
 * Code-only (overrides, never the JSON file): customRules — an array of
 *   rule objects { name, check(ctx) } appended to `rules` and run through
 *   the same evaluatePolicy path (see validateCustomRules).
 */
export function loadConfig({ configPath, overrides = {} } = {}) {
  let file = {};
  if (configPath && existsSync(configPath)) {
    try {
      file = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch (err) {
      throw cfgErr(`cannot parse ${configPath}: ${err.message}`);
    }
  } else if (configPath) {
    throw cfgErr(`config file not found: ${configPath}`);
  }
  if (!file || typeof file !== 'object' || Array.isArray(file)) {
    throw cfgErr('config file must contain a JSON object');
  }
  for (const key of Object.keys(file)) {
    if (!KNOWN_KEYS.has(key)) {
      throw cfgErr(
        `unknown config key: ${key} (known keys: ${[...KNOWN_KEYS].sort().join(', ')})`,
      );
    }
  }

  // --- required network identity: no hardcoded chain / RPC / token ------
  const chainIdRaw = pick(overrides, 'PHAROS_CHAIN_ID', file, 'chainId');
  const chainId = chainIdRaw == null ? null : Number(chainIdRaw);
  if (chainId == null || !Number.isInteger(chainId) || chainId <= 0) {
    throw cfgErr(
      'chainId is required and must be a positive integer ' +
        '(set chainId in the config file or PHAROS_CHAIN_ID env var; ' +
        'see config.example.json)',
    );
  }
  const rpcUrl = pick(overrides, 'PHAROS_RPC_URL', file, 'rpcUrl');
  if (typeof rpcUrl !== 'string' || !/^https?:\/\/.+/.test(rpcUrl)) {
    throw cfgErr(
      'rpcUrl is required and must be an http(s) URL ' +
        '(set rpcUrl in the config file or PHAROS_RPC_URL env var)',
    );
  }
  const tokenSymbol = pick(overrides, 'PHAROS_TOKEN_SYMBOL', file, 'tokenSymbol');
  if (typeof tokenSymbol !== 'string' || tokenSymbol.trim() === '') {
    throw cfgErr(
      'tokenSymbol is required and must be a non-empty string ' +
        '(set tokenSymbol in the config file or PHAROS_TOKEN_SYMBOL env var)',
    );
  }

  // --- sponsor addresses (optional; null = "not configured") ------------
  const addresses = {};
  for (const [key, envName] of ADDRESS_KEYS) {
    addresses[key] = requireAddress(pick(overrides, envName, file, key), key, envName);
  }
  // challengeSponsorAddress is an alias for sponsorAddress (the Step 2
  // sponsor); an explicit sponsorAddress wins.
  const challengeAlias = requireAddress(
    pick(overrides, null, file, 'challengeSponsorAddress'),
    'challengeSponsorAddress',
    'SPONSOR_ADDRESS',
  );
  const sponsorAddress = addresses.sponsorAddress ?? challengeAlias;

  // --- tuning knobs ------------------------------------------------------
  const estimateBufferRaw = pick(overrides, 'PHAROS_ESTIMATE_BUFFER', file, 'estimateBuffer', DEFAULT_ESTIMATE_BUFFER);
  const estimateBuffer = Number(estimateBufferRaw);
  if (!Number.isFinite(estimateBuffer) || estimateBuffer <= 1) {
    throw cfgErr(
      `estimateBuffer must be a number > 1 (got: ${estimateBufferRaw}); ` +
        'set estimateBuffer in the config file or PHAROS_ESTIMATE_BUFFER env var',
    );
  }
  const pollIntervalRaw = pick(overrides, 'PHAROS_POLL_INTERVAL_MS', file, 'pollIntervalMs', DEFAULT_POLL_INTERVAL_MS);
  const pollIntervalMs = Number(pollIntervalRaw);
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1000) {
    throw cfgErr(
      `pollIntervalMs must be an integer >= 1000 (got: ${pollIntervalRaw}); ` +
        'set pollIntervalMs in the config file or PHAROS_POLL_INTERVAL_MS env var',
    );
  }
  const headroomRaw = pick(overrides, 'PHAROS_QUOTA_HEADROOM', file, 'quotaHeadroom', DEFAULT_QUOTA_HEADROOM);
  const quotaHeadroom = Number(headroomRaw);
  if (!Number.isFinite(quotaHeadroom) || quotaHeadroom < 0 || quotaHeadroom >= 1) {
    throw cfgErr(
      `quotaHeadroom must be a number in [0, 1) (got: ${headroomRaw}); ` +
        'set quotaHeadroom in the config file or PHAROS_QUOTA_HEADROOM env var',
    );
  }

  // --- rule set ----------------------------------------------------------
  let rules = pick(overrides, null, file, 'rules');
  if (process.env.PHAROS_RULES) {
    rules = process.env.PHAROS_RULES.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (rules !== undefined) {
    try {
      validateRuleNames(rules);
    } catch (err) {
      throw cfgErr(`${err.message} (set rules in the config file or PHAROS_RULES env var)`);
    }
  }

  // --- custom rules (API injection — code only, never the JSON file) -----
  // Rule objects cannot live in a JSON config file, so they come only
  // from loadConfig overrides: loadConfig({ overrides: { customRules } }).
  // They are appended to the configured rule list and run through the
  // same evaluatePolicy path as built-in rules. See
  // validateCustomRules in src/rules/index.js.
  let customRules = [];
  if (overrides.customRules !== undefined) {
    try {
      customRules = validateCustomRules(overrides.customRules);
    } catch (err) {
      throw cfgErr(`${err.message} (pass customRules as loadConfig overrides, not in the config file)`);
    }
  }

  const policy = loadPolicy(overrides.policy ?? file.policy ?? {});
  return {
    rpcUrl,
    chainId,
    explorer: pick(overrides, 'PHAROS_EXPLORER', file, 'explorer', ''),
    tokenSymbol: tokenSymbol.trim(),
    sponsorAddress,
    willPayAddress: addresses.willPayAddress,
    targetedSponsorAddress: addresses.targetedSponsorAddress,
    sponsorRegistryAddress: addresses.sponsorRegistryAddress,
    referenceAppAddress: addresses.referenceAppAddress,
    challengeSponsorAddress: challengeAlias,
    stateFile:
      pick(overrides, 'PREFLIGHT_STATE_FILE', file, 'stateFile', './.preflight-state.json'),
    estimateBuffer,
    pollIntervalMs,
    quotaHeadroom,
    rules: rules ?? [...RULE_NAMES],
    customRules,
    policy,
  };
}

/** Parse a tx JSON file into the shape policy + simulator expect. */
export function parseTxJson(raw) {
  const tx = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const out = {
    from: tx.from,
    to: tx.to,
    data: tx.data ?? '0x',
    valueWei: tx.valueWei ?? tx.value ?? 0,
    gasLimit: tx.gasLimit ?? tx.gas ?? null,
    gasPriceWei: tx.gasPriceWei ?? tx.gasPrice ?? null,
  };
  // Allow human-friendly "valueEther" in examples.
  if (tx.valueEther != null) out.valueWei = BigInt(Math.round(Number(tx.valueEther) * 1e18)).toString();
  return out;
}
