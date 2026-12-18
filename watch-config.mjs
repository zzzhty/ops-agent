import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fixed, labelOK, loadConfig } from './diag.mjs';
import { loadOpsConfig, opsFields } from './ops-config.mjs';

export const severityRank = { info: 1, warning: 2, critical: 3 };
const transitions = ['opened', 'escalated', 'resolved', 'reminder'];
const compare = {
  in: (value, expected) => expected.includes(value),
  below: (value, expected) => value < expected,
  at_most: (value, expected) => value <= expected,
  above: (value, expected) => value > expected,
  at_least: (value, expected) => value >= expected,
};
const statuses = ['ok', 'transport_error', 'http_error'];
const serviceFields = {
  active: ['active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading', 'maintenance', 'refreshing'],
  load: ['loaded', 'masked'],
};
const numericFields = {
  routing: ['default_routes'],
  services: [],
  dns: ['addresses'],
  https: ['http_code', 'dns_s', 'connect_s', 'tls_s', 'total_s'],
};
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const label = value => typeof value === 'string' && labelOK.test(value);
const path = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');

function validateCondition(condition, numbers, strings, failure) {
  if (!fixed(condition, ['field', ...(failure ? ['severity'] : []), ...Object.keys(compare)])
      || typeof condition.field !== 'string'
      || (failure && (typeof condition.severity !== 'string' || !Object.hasOwn(severityRank, condition.severity))))
    throw Error('invalid watch condition');
  const operators = Object.keys(compare).filter(operator => Object.hasOwn(condition, operator));
  if (operators.length !== 1) throw Error('watch condition needs one comparison');
  const [operator] = operators;
  const value = condition[operator];
  const { field } = condition;
  const stringsAllowed = Object.hasOwn(strings, field) ? strings[field] : undefined;
  if (stringsAllowed && operator === 'in' && Array.isArray(value) && value.length
      && value.every(item => stringsAllowed.includes(item))) return;
  if (numbers.includes(field) && operator !== 'in' && Number.isFinite(value) && value >= 0) return;
  throw Error('invalid comparison for watch field');
}

function validateRules(rules, collector) {
  const memory = ['total_bytes', 'available_bytes', 'swap_total_bytes', 'swap_free_bytes'];
  const targets = {
    resources: ['memory', 'root'],
    routing: ['ipv4', 'ipv6'],
    services: collector.services.map(({ label }) => label),
    dns: collector.network.map(({ label }) => label),
    https: collector.network.map(({ label }) => label),
  };
  const seen = new Set();
  for (const rule of rules) {
    if (!fixed(rule, ['check', 'target', 'failures', 'recovery']) || typeof rule.check !== 'string'
        || !Object.hasOwn(targets, rule.check)
        || !targets[rule.check].includes(rule.target)
        || !Array.isArray(rule.failures) || !rule.failures.length
        || !Array.isArray(rule.recovery) || !rule.recovery.length)
      throw Error('invalid watch rule');
    const key = rule.check + '/' + rule.target;
    if (seen.has(key)) throw Error('duplicate watch rule target');
    seen.add(key);
    const numbers = rule.check === 'resources'
      ? (rule.target === 'memory' ? memory : memory.slice(0, 2)) : numericFields[rule.check];
    const strings = { status: rule.check === 'https' ? statuses
      : rule.check === 'dns' ? statuses.slice(0, 2) : ['ok'] };
    if (rule.check === 'services') Object.assign(strings, serviceFields);
    for (const condition of rule.failures) validateCondition(condition, numbers, strings, true);
    for (const condition of rule.recovery) validateCondition(condition, numbers, strings, false);
    if (rule.check === 'services' && !rule.recovery.some(({ field }) => field !== 'status'))
      throw Error('service recovery must check unit state');
  }
}

function notificationConfig(config) {
  if (config === undefined || (fixed(config, ['mode']) && config.mode === 'monitor'))
    return { mode: 'monitor' };
  if (!fixed(config, ['mode', 'url', 'on', 'reminder_seconds', 'idempotent', 'max_attempts',
    'retry_seconds', 'timeout_seconds']) || config.mode !== 'alert'
      || typeof config.url !== 'string' || !Array.isArray(config.on) || !config.on.length
      || !config.on.every(transition => transitions.includes(transition))
      || new Set(config.on).size !== config.on.length) throw Error('invalid notification configuration');
  let url;
  try { url = new URL(config.url); } catch { throw Error('invalid notification URL'); }
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !loopback) || url.username || url.password || url.search || url.hash)
    throw Error('notification URL needs HTTPS or loopback HTTP, without credentials, query or fragment');
  const { idempotent = false, max_attempts = 3, retry_seconds = 30, timeout_seconds = 5,
    reminder_seconds } = config;
  if (typeof idempotent !== 'boolean' || !integer(max_attempts, 1, 10)
      || !integer(retry_seconds, 1, 86400) || !integer(timeout_seconds, 1, 60)
      || (config.on.includes('reminder') !== (reminder_seconds !== undefined))
      || (reminder_seconds !== undefined && !integer(reminder_seconds, 1, 31536000)))
    throw Error('invalid notification limits');
  return { ...config, url: url.href, idempotent, max_attempts, retry_seconds, timeout_seconds };
}

export function loadWatchConfig(file, validateCollector = true) {
  let config;
  try { config = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw Error('could not read watch configuration'); }
  if (!fixed(config, ['profile', 'collector', 'state_dir', 'interval_seconds', 'missed_runs',
    'retention_days', 'network', 'rules', 'notifications', ...opsFields]) || !label(config.profile)
      || !path(config.collector) || !path(config.state_dir) || !integer(config.interval_seconds, 1, 31536000)
      || !['latest', 'skip'].includes(config.missed_runs) || !integer(config.retention_days, 1, 3650)
      || (config.network !== undefined && typeof config.network !== 'boolean') || !Array.isArray(config.rules))
    throw Error('invalid watch configuration');
  const collector = resolve(dirname(file), config.collector);
  if (validateCollector) {
    let profile;
    try { profile = loadConfig(collector); } catch { throw Error('could not load watch collector configuration'); }
    validateRules(config.rules, profile);
  }
  return { ...config, config_path: resolve(file), collector, state_dir: resolve(dirname(file), config.state_dir), network: config.network ?? false,
    notifications: notificationConfig(config.notifications), ...loadOpsConfig(config, dirname(file)) };
}

function matches(condition, observation) {
  const operator = Object.keys(compare).find(name => Object.hasOwn(condition, name));
  const value = observation[condition.field];
  return value !== undefined && compare[operator](value, condition[operator]);
}

export function assess(observations, rules) {
  return rules.map(({ check, target, failures, recovery }) => {
    const group = observations[check];
    const targetObservation = group && Object.hasOwn(group, target) ? group[target] : undefined;
    const observation = (group?.status === 'missing_data' ? group : targetObservation)
      ?? { status: 'missing_data', reason: 'observation_unavailable' };
    const evidence = { check, target, observation };
    if (observation.status === 'missing_data')
      return { ...evidence, assessment: observation.reason === 'network_disabled' ? 'disabled' : 'unknown' };
    const failed = failures.filter(condition => matches(condition, observation))
      .sort((a, b) => severityRank[b.severity] - severityRank[a.severity])[0];
    if (failed) return { ...evidence, assessment: 'failure', severity: failed.severity, matched: [failed] };
    if (observation.status === 'ok' && recovery.every(condition => matches(condition, observation)))
      return { ...evidence, assessment: 'healthy', matched: recovery };
    return { ...evidence, assessment: 'unclassified' };
  });
}
