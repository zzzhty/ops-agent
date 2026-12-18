import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fixed, labelOK } from './diag.mjs';

export const opsFields = ['receiver', 'publisher', 'investigation', 'maintenance', 'digest_seconds',
  'runbooks', 'topology', 'actions'];
export const signalKinds = ['alert', 'heartbeat', 'report', 'result', 'change'];
export const isLabel = value => typeof value === 'string' && labelOK.test(value);
export const isId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(value);
export const isInteger = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
export const isText = (value, max) => typeof value === 'string' && value.trim().length > 0
  && value.length <= max && !value.includes('\0');
const timestamp = value => isInteger(value, 1, 8640000000000000);
const selectorFields = ['host', 'check', 'target'];
const selector = value => fixed(value, selectorFields) && Object.keys(value).length > 0
  && Object.values(value).every(isLabel);
const path = value => isText(value, 4096);
const list = (value, test, max = 64) => Array.isArray(value) && value.length <= max && value.every(test);
const unique = list => new Set(list).size === list.length;

export function matchesScope(scope, event) {
  return (scope.host === undefined || scope.host === event.host)
    && (scope.check === undefined || scope.check === event.check_name)
    && (scope.target === undefined || scope.target === event.target);
}

// No symlinks, special files or unlimited reads for operator-provided content.
function readBounded(path, maxBytes, secret = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes
        || (secret && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
      throw Error('invalid file');
    const buffer = Buffer.alloc(maxBytes + 1);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > maxBytes) throw Error('invalid file size');
    return buffer.toString('utf8', 0, bytes);
  } finally { closeSync(fd); }
}

export function readSecret(path) {
  try {
    const value = readBounded(path, 4096, true).trim();
    if (!/^[!-~]{1,4096}$/.test(value)) throw Error('invalid token');
    return value;
  } catch {
    const error = Error('credential file must contain a token and be private, regular and owned by the current user');
    error.code = 'INVALID_CREDENTIAL_FILE';
    throw error;
  }
}

// The watch profile does not name the model credential. The investigation worker
// reads this file once when that worker starts. XDG_CONFIG_HOME wins over HOME.
export function modelKeyFile() {
  const configured = process.env.XDG_CONFIG_HOME;
  const home = process.env.HOME;
  const base = configured || (home ? home + '/.config' : '');
  if (!base || base.includes('\0')) {
    const error = Error('credential file must contain a token and be private, regular and owned by the current user');
    error.code = 'INVALID_CREDENTIAL_FILE';
    throw error;
  }
  return base.replace(/\/+$/, '') + '/ops-agent/model.token';
}

export const readRunbook = path => readBounded(path, 8192);

function receiverConfig(receiver, dir) {
  if (receiver === undefined) return null;
  if (!fixed(receiver, ['bind', 'port', 'sources']) || !['127.0.0.1', '::1'].includes(receiver.bind ?? '127.0.0.1')
      || !isInteger(receiver.port, 1, 65535) || !list(receiver.sources, source =>
        fixed(source, ['id', 'token_file', 'hosts', 'kinds', 'heartbeat_timeout_seconds', 'report_timeout_seconds'])
        && isLabel(source.id) && source.id !== 'local' && path(source.token_file)
        && list(source.hosts, isLabel) && source.hosts.length > 0 && unique(source.hosts)
        && list(source.kinds, kind => signalKinds.includes(kind), signalKinds.length)
        && source.kinds.length > 0 && unique(source.kinds)
        && (source.heartbeat_timeout_seconds === undefined
          || (source.kinds.includes('heartbeat') && isInteger(source.heartbeat_timeout_seconds, 2, 86400)))
        && (source.report_timeout_seconds === undefined
          || (source.kinds.includes('report') && isInteger(source.report_timeout_seconds, 2, 31536000))))
      || !receiver.sources.length || !unique(receiver.sources.map(source => source.id)))
    throw Error('invalid receiver configuration');
  return { ...receiver, bind: receiver.bind ?? '127.0.0.1', sources: receiver.sources.map(source => ({
    ...source, token_file: resolve(dir, source.token_file),
  })) };
}

function publisherConfig(publisher, dir) {
  if (publisher === undefined) return null;
  if (!fixed(publisher, ['url', 'token_file', 'interval_seconds']) || !path(publisher.url)
      || !path(publisher.token_file) || !isInteger(publisher.interval_seconds, 1, 43200))
    throw Error('invalid publisher configuration');
  let url;
  try { url = new URL(publisher.url); } catch { throw Error('invalid publisher URL'); }
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !loopback) || url.username || url.password || url.search || url.hash
      || !/^\/signals\/[a-z][a-z0-9_-]{0,31}$/.test(url.pathname))
    throw Error('publisher URL needs HTTPS or loopback HTTP and a /signals/SOURCE path');
  return { ...publisher, url: url.href, token_file: resolve(dir, publisher.token_file) };
}

function investigationConfig(value, dir) {
  if (value === undefined) return null;
  if (!fixed(value, ['provider', 'model', 'key_file', 'auto', 'cooldown_seconds', 'timeout_seconds',
    'model_calls_per_request', 'model_calls_per_day']) || !/^[a-z][a-z0-9-]{0,63}$/.test(value.provider ?? '')
      || !isText(value.model, 200) || !/^[a-zA-Z0-9][a-zA-Z0-9._/:-]*$/.test(value.model)
      || (value.key_file !== undefined && !path(value.key_file)) || !Array.isArray(value.auto)
      || !value.auto.every(trigger => ['opened', 'escalated', 'evidence_changed', 'resolved'].includes(trigger))
      || !unique(value.auto) || !isInteger(value.cooldown_seconds, 1, 86400)
      || !isInteger(value.timeout_seconds, 1, 3600) || !isInteger(value.model_calls_per_request, 1, 20)
      || !isInteger(value.model_calls_per_day, 1, 10000))
    throw Error('invalid investigation configuration');
  return { ...value, key_file: value.key_file === undefined ? undefined : resolve(dir, value.key_file) };
}

export function loadOpsConfig(config, dir) {
  const { rules, maintenance = [], runbooks = [], topology = [], actions = [], digest_seconds } = config;
  if (!list(maintenance, window => fixed(window, ['scope', 'starts_at', 'ends_at'])
      && selector(window.scope) && timestamp(window.starts_at) && timestamp(window.ends_at)
      && window.ends_at > window.starts_at)
      || (digest_seconds !== undefined && !isInteger(digest_seconds, 1, 604800)))
    throw Error('invalid maintenance or digest configuration');
  if (!list(runbooks, book => fixed(book, ['id', 'scope', 'file']) && isLabel(book.id)
      && selector(book.scope) && path(book.file)) || !unique(runbooks.map(book => book.id)))
    throw Error('invalid runbook configuration');
  if (!list(topology, service => fixed(service, ['id', 'scope', 'depends_on']) && isLabel(service.id)
      && selector(service.scope) && list(service.depends_on, isLabel) && unique(service.depends_on))
      || !unique(topology.map(service => service.id))
      || topology.some(service => service.depends_on.some(id => id === service.id || !topology.some(item => item.id === id))))
    throw Error('invalid topology configuration');
  if (!list(actions, action => fixed(action, ['id', 'check', 'target', 'executable', 'args', 'timeout_seconds',
    'approval_seconds']) && isLabel(action.id) && isLabel(action.check) && isLabel(action.target)
      && rules.some(rule => rule.check === action.check && rule.target === action.target)
      && path(action.executable) && isAbsolute(action.executable)
      && list(action.args, arg => typeof arg === 'string' && arg.length <= 4096 && !arg.includes('\0'), 32)
      && isInteger(action.timeout_seconds, 1, 300) && isInteger(action.approval_seconds, 1, 86400))
      || !unique(actions.map(action => action.id)))
    throw Error('invalid action configuration');
  return { receiver: receiverConfig(config.receiver, dir), publisher: publisherConfig(config.publisher, dir),
    investigation: investigationConfig(config.investigation, dir), maintenance, digest_seconds, topology,
    runbooks: runbooks.map(book => ({ ...book, file: resolve(dir, book.file) })), actions };
}
