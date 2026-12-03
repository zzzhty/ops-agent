import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { fixed } from './diag.mjs';
import { isId, isInteger, isLabel, readSecret } from './ops-config.mjs';
import { severityRank } from './watch-config.mjs';

const common = ['id', 'kind', 'host', 'observed_at'];
const assessments = ['failure', 'healthy', 'unknown', 'disabled', 'unclassified'];
const statuses = ['ok', 'missing_data', 'transport_error', 'http_error'];
const serviceStates = ['active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading', 'maintenance', 'refreshing'];
const severity = value => typeof value === 'string' && Object.hasOwn(severityRank, value);
const checkName = value => isLabel(value) && value !== 'host';
const numeric = ['default_routes', 'addresses', 'http_code', 'dns_s', 'connect_s', 'tls_s', 'total_s',
  'total_bytes', 'available_bytes', 'swap_total_bytes', 'swap_free_bytes'];
const observationFields = ['status', 'reason', 'active', 'load', ...numeric];
const bodyLimit = 64 * 1024;

function finding(value) {
  if (!fixed(value, ['check', 'target', 'assessment', 'severity', 'observation'])
      || !checkName(value.check) || !isLabel(value.target) || !assessments.includes(value.assessment)
      || (value.assessment === 'failure' ? !severity(value.severity) : value.severity !== undefined)
      || !fixed(value.observation, observationFields) || !statuses.includes(value.observation.status)
      || (value.assessment === 'healthy' && value.observation.status !== 'ok')
      || (value.observation.reason !== undefined && !isLabel(value.observation.reason))
      || (value.observation.active !== undefined && !serviceStates.includes(value.observation.active))
      || (value.observation.load !== undefined && !['loaded', 'masked'].includes(value.observation.load))
      || numeric.some(key => value.observation[key] !== undefined
        && (!Number.isFinite(value.observation[key]) || value.observation[key] < 0)))
    throw Error('invalid finding');
  return { check: value.check, target: value.target, assessment: value.assessment,
    ...(value.severity ? { severity: value.severity } : {}),
    observation: Object.fromEntries(observationFields.filter(key => Object.hasOwn(value.observation, key))
      .map(key => [key, value.observation[key]])) };
}

function normalize(value) {
  if (!value || !isId(value.id) || !isLabel(value.host) || !isInteger(value.observed_at, 1, 8640000000000000))
    throw Error('invalid signal');
  const packet = Object.fromEntries(common.map(key => [key, value[key]]));
  switch (value.kind) {
    case 'heartbeat':
      if (fixed(value, common)) return packet;
      break;
    case 'alert':
      if (fixed(value, [...common, 'check', 'target', 'status', 'severity', 'code'])
          && ['firing', 'resolved'].includes(value.status) && isLabel(value.code)) {
        return { ...packet, ...finding({ check: value.check, target: value.target,
          assessment: value.status === 'firing' ? 'failure' : 'healthy', severity: value.severity,
          observation: { status: 'ok', reason: value.code } }) };
      }
      break;
    case 'report':
      if (fixed(value, [...common, 'findings']) && Array.isArray(value.findings) && value.findings.length <= 128) {
        const findings = value.findings.map(finding);
        if (new Set(findings.map(item => item.check + '/' + item.target)).size === findings.length)
          return { ...packet, findings };
      }
      break;
    case 'result':
      if (fixed(value, [...common, 'investigation_id', 'outcome', 'reference'])
          && isInteger(value.investigation_id, 1, Number.MAX_SAFE_INTEGER)
          && ['success', 'failure', 'unknown'].includes(value.outcome) && isId(value.reference))
        return { ...packet, investigation_id: value.investigation_id, outcome: value.outcome, reference: value.reference };
      break;
    case 'change':
      if (fixed(value, [...common, 'service', 'change', 'reference']) && isLabel(value.service)
          && ['deploy', 'rollback', 'config'].includes(value.change) && isId(value.reference))
        return { ...packet, service: value.service, change: value.change, reference: value.reference };
      break;
  }
  throw Error('invalid signal');
}

function auth(header, token) {
  const sent = Buffer.from(header ?? '');
  return sent.length === token.length && timingSafeEqual(sent, token);
}

async function receive(request, response, store, sources) {
  request.on('error', () => response.destroy());
  const path = /^\/signals\/([a-z][a-z0-9_-]{0,31})$/.exec(request.url ?? '');
  const source = path && sources.get(path[1]);
  const reply = (code, status) => {
    request.resume();
    if (response.destroyed) return;
    response.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify({ status }));
  };
  if (!source) return reply(404, 'not_found');
  if (request.method !== 'POST') return reply(405, 'method_not_allowed');
  if (!auth(request.headers.authorization, source.token)) return reply(401, 'unauthorized');
  if (!/^application\/json(?:\s*;.*)?$/i.test(request.headers['content-type'] ?? '')
      || request.headers['content-encoding']) return reply(415, 'unsupported_body');
  if (Number(request.headers['content-length']) > bodyLimit) return reply(413, 'body_too_large');
  const chunks = [];
  let size = 0, packet;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > bodyLimit) return reply(413, 'body_too_large');
      chunks.push(chunk);
    }
    packet = normalize(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));
  } catch { return reply(400, 'invalid_signal'); }
  if (!source.hosts.includes(packet.host) || !source.kinds.includes(packet.kind)) return reply(403, 'out_of_scope');
  let result;
  try { result = store.acceptSignal(source, packet, Date.now()); }
  catch {
    try { store.worker('receiver', 'storage_error'); } catch { /* Report HTTP failure after a database error. */ }
    return reply(503, 'storage_error');
  }
  const status = { accepted: 202, duplicate: 200, conflict: 409, outside_window: 422 }[result];
  return reply(status, result);
}

export async function receiveSignals(store, config, signal) {
  const credentials = config.sources.map(source => readSecret(source.token_file));
  if (new Set(credentials).size !== credentials.length) {
    const error = Error('receiver sources need distinct credentials');
    error.code = 'DUPLICATE_SOURCE_CREDENTIAL';
    throw error;
  }
  const sources = new Map(config.sources.map((source, index) => [source.id, { ...source,
    token: Buffer.from('Bearer ' + credentials[index]) }]));
  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000, keepAliveTimeout: 2000 },
    (request, response) => receive(request, response, store, sources).catch(() => response.destroy()));
  server.setTimeout(10000);
  const stop = () => { server.close(); server.closeAllConnections(); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (signal.aborted) return;
    await new Promise((resolve, reject) => {
      server.once('close', resolve);
      server.once('error', reject);
      server.listen(config.port, config.bind, () => {
        try { store.worker('receiver', 'listening'); } catch (error) { reject(error); }
      });
    });
  } finally {
    stop();
    signal.removeEventListener('abort', stop);
  }
}

function reportFinding(item) {
  return finding({ check: item.check, target: item.target, assessment: item.assessment, severity: item.severity,
    observation: Object.fromEntries(observationFields.filter(key => Object.hasOwn(item.observation, key))
      .map(key => [key, item.observation[key]])) });
}

async function publish(config, token, packet, signal) {
  try {
    const response = await fetch(config.url, { method: 'POST', redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(packet) });
    await response.body?.cancel().catch(() => {});
    return response.ok ? 'connected' : 'http_' + response.status;
  } catch { return 'transport_error'; }
}

export async function publishSignals(store, config, signal) {
  const token = readSecret(config.token_file);
  const host = store.config.profile;
  let latestReport;
  while (!signal.aborted) {
    const now = Date.now();
    const result = await publish(config, token, { id: host + '-heartbeat-' + now, kind: 'heartbeat', host,
      observed_at: now }, signal);
    let report = 'connected';
    if (result === 'connected') {
      const scan = store.get("SELECT id, finished_at, assessments FROM scans WHERE status = 'succeeded' ORDER BY id DESC LIMIT 1");
      if (scan && scan.id !== latestReport && !signal.aborted) {
        report = await publish(config, token, { id: host + '-report-' + scan.id + '-' + scan.finished_at,
          kind: 'report', host, observed_at: scan.finished_at,
          findings: JSON.parse(scan.assessments).map(reportFinding) }, signal);
        if (report === 'connected') latestReport = scan.id;
      }
    }
    if (signal.aborted) break;
    store.worker('publisher', result === 'connected' ? report : result);
    try { await setTimeout(config.interval_seconds * 1000, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
}
