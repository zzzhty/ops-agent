import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { OpsStore } from '../ops-store.mjs';
import { loadWatchConfig } from '../watch-config.mjs';
import { publishSignals, receiveSignals } from '../signals.mjs';

const start = 1800000000000;
const source = { id: 'agent', token_file: 'secret', hosts: ['edge'], kinds: ['heartbeat', 'report'],
  heartbeat_timeout_seconds: 3, report_timeout_seconds: 4 };
const receiver = (port = 10001, sources = [source]) => ({ port, sources });
const failure = { check: 'services', target: 'web', assessment: 'failure', severity: 'warning',
  observation: { status: 'ok', active: 'failed' } };
const healthy = { check: 'services', target: 'web', assessment: 'healthy',
  observation: { status: 'ok', active: 'active' } };
const unknown = { check: 'services', target: 'web', assessment: 'unknown',
  observation: { status: 'missing_data', reason: 'observation_unavailable' } };
const report = (id, at, findings = [failure], host = 'edge') => ({ id, kind: 'report', host, observed_at: at, findings });
const heartbeat = (id, at, host = 'edge') => ({ id, kind: 'heartbeat', host, observed_at: at });

function sandbox(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'report-freshness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'watch.json');
  const config = { profile: 'hub', collector: 'collector.json', state_dir: 'state', interval_seconds: 300,
    missed_runs: 'skip', retention_days: 30, rules: [], ...overrides };
  writeFileSync(join(dir, 'collector.json'), '{"services":[],"network":[]}');
  writeFileSync(join(dir, 'secret'), 'synthetic-loopback-token', { mode: 0o600 });
  const save = () => writeFileSync(file, JSON.stringify(config));
  save();
  return { file, config, save, dir };
}

function openEvent(store, target, host = 'edge', id = 'agent') {
  return store.get(`SELECT * FROM events WHERE host = ? AND source = ? AND target = ? AND state = 'open'`, host, id, target);
}

function transitions(store, id) { return store.event(id).timeline.map(row => row.transition); }
function reportHead(store, host = 'edge', id = 'agent') {
  return store.status().reports.find(row => row.host === host && row.source === id);
}
function tick(store, now) { store.checkHeartbeats(now); store.checkReports(now); }
function scan(store, now, findings) {
  const id = store.enqueue(now);
  assert.equal(store.claimScan(now).id, Number(id));
  if (findings === null) store.failScan(id, now, 'collector_failed');
  else store.finishScan(id, now, {}, findings);
}
async function until(check, description) {
  const end = performance.now() + 10000;
  do { if (check()) return; await sleep(20); } while (performance.now() < end);
  assert.fail('Timed out waiting for ' + description);
}
async function listenPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

test('report timeout is explicit, bounded, and independent of heartbeat permission', t => {
  const work = sandbox(t, { receiver: receiver() });
  for (const bad of [0, 1, -1, 2.5, '4', null, 31536001]) {
    work.config.receiver.sources = [{ ...source, report_timeout_seconds: bad }]; work.save();
    assert.throws(() => loadWatchConfig(work.file), /invalid receiver configuration/);
  }
  work.config.receiver.sources = [{ ...source, kinds: ['heartbeat'] }]; work.save();
  assert.throws(() => loadWatchConfig(work.file), /invalid receiver configuration/);
  work.config.receiver.sources = [{ ...source, kinds: ['report'], heartbeat_timeout_seconds: undefined,
    report_timeout_seconds: 31536000 }]; work.save();
  assert.equal(loadWatchConfig(work.file).receiver.sources[0].report_timeout_seconds, 31536000);
  work.config.receiver.sources = [{ ...source, report_timeout_seconds: undefined }]; work.save();
  const store = new OpsStore(loadWatchConfig(work.file));
  try {
    tick(store, start);
    store.acceptSignal(store.config.receiver.sources[0], heartbeat('alive', start + 10000), start + 10000);
    tick(store, start + 10000);
    assert.deepEqual(store.status().reports, []);
    assert.equal(store.status().events.length, 0);
  } finally { store.close(); }
});

test('isolated publisher and receiver: failed scans do not stop heartbeats, missing/stale evidence opens and recovers independently', async t => {
  const port = await listenPort();
  const hubWork = sandbox(t, { receiver: receiver(port), notifications: { mode: 'alert',
    url: 'http://127.0.0.1:1/hook', on: ['opened', 'resolved'] } });
  const remoteWork = sandbox(t, { profile: 'edge', publisher: {
    url: 'http://127.0.0.1:' + port + '/signals/agent', token_file: 'secret', interval_seconds: 1 } });
  const hub = new OpsStore(loadWatchConfig(hubWork.file));
  const remote = new OpsStore(loadWatchConfig(remoteWork.file));
  const sink = new AbortController(), agent = new AbortController();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const receiving = receiveSignals(hub, hub.config.receiver, sink.signal);
  let publishing;
  const post = packet => fetch(remote.config.publisher.url, { method: 'POST', body: JSON.stringify(packet),
    headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic-loopback-token' } });
  const published = () => until(() => remote.get("SELECT * FROM worker_status WHERE name = 'publisher'")?.at === now,
    'publisher completed cycle');
  try {
    await until(() => hub.get("SELECT status FROM worker_status WHERE name = 'receiver'")?.status === 'listening', 'receiver listening');
    tick(hub, now);
    scan(remote, now, null);
    publishing = publishSignals(remote, remote.config.publisher, agent.signal);
    await published();
    assert.equal(hub.get("SELECT count(*) AS n FROM signals WHERE kind = 'report'").n, 0);
    assert.equal(reportHead(hub).last_seen_at, null);
    now += 4000;
    scan(remote, now, null);
    await published(); tick(hub, now);
    const missing = openEvent(hub, 'report');
    assert.ok(missing);
    assert.equal(JSON.parse(missing.evidence).observation.reason, 'report_missing');
    assert.equal(openEvent(hub, 'heartbeat'), undefined);
    assert.equal(remote.status().last_failure.finished_at, now);
    assert.equal(remote.get("SELECT status FROM worker_status WHERE name = 'publisher'").status, 'connected');
    assert.equal(hub.event(missing.id).deliveries.length, 1);
    tick(hub, now); tick(hub, now);
    assert.deepEqual(transitions(hub, missing.id), ['opened']);

    now += 1000;
    scan(remote, now, [failure]);
    await published(); tick(hub, now);
    const service = openEvent(hub, 'web');
    assert.ok(service);
    assert.deepEqual(transitions(hub, missing.id), ['opened', 'resolved']);
    assert.equal(hub.event(missing.id).deliveries.length, 2);
    const original = JSON.parse(hub.get("SELECT payload FROM signals WHERE kind = 'report'").payload);
    const firstReportAt = now;

    now += 4000;
    scan(remote, now, null);
    await published(); tick(hub, now);
    const stale = openEvent(hub, 'report');
    assert.ok(stale && stale.id !== missing.id);
    assert.equal(JSON.parse(stale.evidence).observation.reason, 'report_overdue');
    assert.equal(openEvent(hub, 'heartbeat'), undefined);
    assert.equal(reportHead(hub).last_seen_at, firstReportAt);
    assert.equal(remote.status().last_success.finished_at, firstReportAt);
    assert.equal(hub.get("SELECT count(*) AS n FROM signals WHERE kind = 'report'").n, 1);
    const duplicate = await post(original); assert.equal(duplicate.status, 200); await duplicate.text();
    const late = await post(report('late', firstReportAt - 1, [healthy]));
    assert.equal(late.status, 202); await late.text();
    tick(hub, now);
    assert.equal(reportHead(hub).last_received_at, firstReportAt);
    assert.deepEqual(transitions(hub, stale.id), ['opened']);
    assert.equal(hub.event(service.id).state, 'open');

    now += 1000;
    scan(remote, now, [unknown]);
    await published(); tick(hub, now);
    assert.deepEqual(transitions(hub, stale.id), ['opened', 'resolved']);
    assert.equal(hub.event(service.id).state, 'open');
    assert.equal(hub.event(service.id).assessment, 'unknown');
    now += 1000;
    scan(remote, now, [healthy]);
    await published(); tick(hub, now);
    assert.equal(hub.event(service.id).state, 'resolved');
    assert.equal(openEvent(hub, 'report'), undefined);
    assert.equal(openEvent(hub, 'heartbeat'), undefined);
  } finally {
    agent.abort(); sink.abort();
    await Promise.allSettled([receiving, publishing]);
    hub.close(); remote.close();
  }
});

test('late, equal-timestamp and duplicate reports cannot refresh expired evidence; only an advanced fresh report resolves it', t => {
  const work = sandbox(t, { receiver: receiver(), notifications: { mode: 'alert',
    url: 'http://127.0.0.1:1/hook', on: ['opened', 'resolved', 'reminder'], reminder_seconds: 1 } });
  const store = new OpsStore(loadWatchConfig(work.file));
  const src = store.config.receiver.sources[0];
  const accept = (packet, now) => store.acceptSignal(src, packet, now);
  try {
    tick(store, start);
    const original = report('first', start, []);
    assert.equal(accept(original, start), 'accepted');
    accept(heartbeat('alive', start + 3999), start + 3999);
    tick(store, start + 3999); assert.equal(openEvent(store, 'report'), undefined);
    tick(store, start + 4000);
    const stale = openEvent(store, 'report'); assert.ok(stale);
    assert.equal(accept(original, start + 8000), 'duplicate');
    assert.equal(accept({ ...original, findings: [healthy] }, start + 8000), 'conflict');
    assert.equal(accept(report('same-time', start, []), start + 8000), 'accepted');
    assert.equal(reportHead(store).last_received_at, start);
    assert.equal(accept(report('newer-but-expired', start + 3000, []), start + 8000), 'accepted');
    assert.equal(reportHead(store).last_seen_at, start + 3000);
    tick(store, start + 8000);
    assert.equal(openEvent(store, 'report').id, stale.id);
    assert.deepEqual(transitions(store, stale.id), ['opened']);
    assert.deepEqual(store.event(stale.id).deliveries.map(row => row.transition), ['opened', 'reminder']);
    tick(store, start + 8000);
    assert.equal(store.event(stale.id).deliveries.length, 2);
    const offline = openEvent(store, 'heartbeat'); assert.ok(offline);
    // Observation predates the receiver's timeout check but is still fresh at receipt.
    assert.equal(accept(report('fresh', start + 7000, []), start + 9000), 'accepted');
    assert.deepEqual(transitions(store, stale.id), ['opened', 'resolved']);
    assert.equal(store.event(offline.id).state, 'open');
    accept(heartbeat('back', start + 9000), start + 9000);
    assert.equal(store.event(offline.id).state, 'resolved');
    assert.equal(accept(report('late-after-recovery', start + 6000, []), start + 9000), 'accepted');
    assert.equal(openEvent(store, 'report'), undefined);
    assert.equal(reportHead(store).last_seen_at, start + 7000);
    assert.equal(reportHead(store).last_received_at, start + 9000);
  } finally { store.close(); }
});

test('report heads are per source and host, persist after pruning/restart, and bootstrap from pre-upgrade signals', t => {
  const old = { ...source, report_timeout_seconds: undefined };
  const work = sandbox(t, { receiver: receiver(10001, [old]) });
  let store = new OpsStore(loadWatchConfig(work.file));
  const original = report('legacy-report', start);
  try {
    store.acceptSignal(store.config.receiver.sources[0], original, start);
    const service = openEvent(store, 'web');
    // Simulate the pre-upgrade schema: retained signals and events, no report_hosts table.
    store.db.exec('DROP TABLE IF EXISTS report_hosts');
    store.close(); store = null;
    work.config.receiver.sources = [{ ...source, hosts: ['edge', 'other'] },
      { ...source, id: 'second', hosts: ['edge'] }]; work.save();
    let reader = new OpsStore(loadWatchConfig(work.file), true);
    try { assert.deepEqual(reader.status().reports, []); } finally { reader.close(); }
    store = new OpsStore(loadWatchConfig(work.file));
    tick(store, start + 10000);
    assert.equal(reportHead(store).last_seen_at, start);
    const stale = openEvent(store, 'report'); assert.ok(stale);
    assert.equal(reportHead(store, 'other').last_seen_at, null);
    assert.equal(reportHead(store, 'edge', 'second').last_seen_at, null);
    assert.equal(openEvent(store, 'report', 'other'), undefined);
    assert.equal(openEvent(store, 'report', 'edge', 'second'), undefined);
    assert.equal(store.event(service.id).state, 'open');
    tick(store, start + 14000);
    assert.ok(openEvent(store, 'report', 'other'));
    assert.ok(openEvent(store, 'report', 'edge', 'second'));
    store.acceptSignal(store.config.receiver.sources[0], report('new', start + 14000, []), start + 14000);
    assert.equal(store.event(stale.id).state, 'resolved');
    assert.ok(openEvent(store, 'report', 'other'));
    assert.ok(openEvent(store, 'report', 'edge', 'second'));
    const later = start + 31 * 86400000;
    store.prune(later);
    assert.equal(store.get("SELECT count(*) AS n FROM signals WHERE kind = 'report'").n, 0);
    store.close(); store = new OpsStore(loadWatchConfig(work.file));
    tick(store, later);
    assert.equal(reportHead(store).last_seen_at, start + 14000);
    assert.equal(reportHead(store).last_received_at, start + 14000);
    assert.ok(openEvent(store, 'report'));
    assert.equal(store.event(service.id).state, 'open');
  } finally { store?.close(); }
});


test('report-only source: first expired packet is not recovery; future timestamps do not extend freshness', t => {
  const work = sandbox(t, { receiver: receiver(10001, [{ ...source, kinds: ['report'],
    heartbeat_timeout_seconds: undefined }]) });
  const store = new OpsStore(loadWatchConfig(work.file));
  const src = store.config.receiver.sources[0];
  try {
    tick(store, start);
    tick(store, start + 4000);
    const missing = openEvent(store, 'report');
    assert.ok(missing);
    assert.equal(JSON.parse(missing.evidence).observation.reason, 'report_missing');
    assert.equal(store.acceptSignal(src, report('expired-first', start, []), start + 4000), 'accepted');
    tick(store, start + 4000);
    assert.equal(openEvent(store, 'report').id, missing.id);
    assert.equal(store.event(missing.id).evidence.observation.reason, 'report_overdue');
    assert.deepEqual(transitions(store, missing.id), ['opened', 'evidence_changed']);
    assert.equal(store.acceptSignal(src, report('too-far-future', start + 35001, []), start + 5000), 'outside_window');
    assert.equal(store.acceptSignal(src, report('clock-skew', start + 10000, []), start + 5000), 'accepted');
    assert.equal(store.event(missing.id).state, 'resolved');
    tick(store, start + 9000);
    assert.ok(openEvent(store, 'report'));
    assert.equal(openEvent(store, 'heartbeat'), undefined);
  } finally { store.close(); }
});

test('watch operations loop detects a report-only source without incoming traffic', async t => {
  const port = await listenPort();
  const work = sandbox(t, { interval_seconds: 31536000, receiver: receiver(port, [{ ...source, kinds: ['report'],
    heartbeat_timeout_seconds: undefined, report_timeout_seconds: 2 }]) });
  // Call the real watch entry point, but schedule no scans and enable no model, repair or delivery worker.
  const entry = new URL('../watch.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { runWatchCommand } from ${JSON.stringify(entry)}; await runWatchCommand('watch', ['--config', process.argv[1]]);`,
    work.file], { env: { PATH: '/usr/bin:/bin', HOME: work.dir, LANG: 'C', LC_ALL: 'C' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
  const closed = once(child, 'exit');
  try {
    const db = join(work.dir, 'state', 'ops.sqlite');
    await until(() => {
      if (!existsSync(db)) return false;
      try {
        const reader = new OpsStore(loadWatchConfig(work.file, false), true);
        try {
          const listening = reader.get("SELECT status FROM worker_status WHERE name = 'receiver'")?.status === 'listening';
          return listening && openEvent(reader, 'report')?.assessment === 'failure'
            && !openEvent(reader, 'heartbeat') && Object.keys(reader.status().scans).length === 0;
        } finally { reader.close(); }
      } catch { return false; } // Initialization can be in progress.
    }, 'automatic report timeout');
  } finally {
    child.kill('SIGTERM');
    const [code, signal] = await closed;
    assert.equal(signal, null, stderr);
    assert.equal(code, 0, stderr);
  }
});
