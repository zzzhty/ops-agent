import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createCollector, loadConfig, report } from '../diag.mjs';
import { fixture } from '../fixture.mjs';
import { assess, loadWatchConfig } from '../watch-config.mjs';
import { WatchStore } from '../watch-store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const live = process.platform === 'linux' && process.getuid() !== 0;

function sandbox(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'watch.json');
  const collector = join(dir, 'collect.json');
  const config = { ...JSON.parse(readFileSync(join(root, 'config/watch.example.json'), 'utf8')),
    collector, state_dir: join(dir, 'state'), interval_seconds: 86400, ...overrides };
  const save = () => writeFileSync(path, JSON.stringify(config));
  writeFileSync(collector, readFileSync(join(root, 'config/edge.example.json')));
  save();
  return { path, config, collector, save };
}

function cli(path, mode, ...args) {
  return spawnSync('./run.sh', [mode, '--config', path, ...args], { cwd: root, encoding: 'utf8', timeout: 6000 });
}

function read(path, mode, ...args) {
  const result = cli(path, mode, ...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function start(path) {
  const child = spawn('./run.sh', ['watch', '--config', path], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  return {
    child,
    result: once(child, 'exit').then(([code, signal]) => ({ code, signal, stderr })),
    async stop(signal = 'SIGTERM') {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      return this.result;
    },
  };
}

async function until(probe, description) {
  const deadline = performance.now() + 8000;
  do {
    const value = probe();
    if (value) return value;
    await wait(60);
  } while (performance.now() < deadline);
  assert.fail('timed out waiting for ' + description);
}

test('watch rules preserve evidence and continue after an individual probe times out', t => {
  const work = sandbox(t);
  const config = loadWatchConfig(work.path);
  const profile = loadConfig(work.collector);
  const options = fixture(profile, 'degraded');
  const degraded = report(createCollector(profile, { ...options, network: true, run(name, args) {
    return name === 'ip' && args.includes('-4') ? { error: 'ETIMEDOUT' } : options.run(name, args);
  } })).observations;
  const assessments = assess(degraded, config.rules);
  assert.equal(degraded.routing.ipv4.status, 'missing_data');
  assert.equal(degraded.routing.ipv6.status, 'ok');
  assert.equal(assessments[0].observation.status, 'ok');
  assert.equal(assessments[0].observation.active, 'failed');
  assert.equal(assessments[0].severity, 'critical');
  assert.equal(assessments[2].observation.status, 'http_error');
  assert.equal(assess(degraded, [{ ...config.rules[0], target: 'gateway' }])[0].assessment, 'unknown');
  assert.equal(assess({ services: {} }, [{ ...config.rules[0], target: 'constructor' }])[0].assessment, 'unknown');
  const disabled = report(createCollector(profile, fixture(profile))).observations;
  assert.equal(assess(disabled, config.rules)[2].assessment, 'disabled');
  assert.equal(assess(disabled, config.rules)[0].assessment, 'healthy');

  work.config.rules[0].failures[0].command = 'unapproved';
  work.save();
  assert.throws(() => loadWatchConfig(work.path), /invalid watch condition/);
  delete work.config.rules[0].failures[0].command;
  work.config.rules[0].target = 'unconfigured';
  work.save();
  assert.throws(() => loadWatchConfig(work.path), /invalid watch rule/);
});

test('event transitions, reminders and delivery metadata survive reopen and expire with history', t => {
  const work = sandbox(t, { retention_days: 1, notifications: {
    mode: 'alert', url: 'https://example.org/receiver', idempotent: true,
    on: ['opened', 'escalated', 'resolved', 'reminder'], reminder_seconds: 2,
  } });
  const config = loadWatchConfig(work.path);
  const [rule] = config.rules;
  let store = new WatchStore(config);
  t.after(() => store.close());
  const sample = (at, observation) => {
    store.enqueue(at);
    const scan = store.claimScan(at);
    const observations = { services: { ssh: observation } };
    store.finishScan(scan.id, at, observations, assess(observations, [rule]));
  };
  const unit = active => ({ status: 'ok', load: 'loaded', active });
  sample(1000, unit('inactive'));
  const event = store.status().events[0].id;
  sample(1500, unit('inactive'));
  sample(3000, unit('inactive'));
  sample(3100, unit('failed'));
  const failed = store.enqueue(3200);
  store.claimScan(3200);
  store.failScan(failed, 3200, 'collection_timeout');
  assert.equal(store.event(event).assessment, 'unknown');
  assert.equal(store.event(event).state, 'open');

  store.close();
  store = new WatchStore(config);
  store.recover(3300);
  sample(3400, { status: 'missing_data', reason: 'unit_state_unavailable' });
  assert.equal(store.event(event).state, 'open');
  sample(3500, unit('active'));
  const closed = store.event(event);
  assert.equal(closed.state, 'resolved');
  assert.equal(closed.opened_at, 1000);
  assert.equal(closed.last_seen_at, 3500);
  assert.deepEqual(closed.timeline.map(entry => entry.transition),
    ['opened', 'escalated', 'evidence_changed', 'evidence_changed', 'resolved']);
  assert.deepEqual(closed.deliveries.map(entry => entry.transition), ['opened', 'reminder', 'escalated', 'resolved']);
  assert.doesNotMatch(JSON.stringify(closed), /example\.org/);
  sample(3600, unit('failed'));
  const active = store.status().events[0];
  assert.notEqual(active.id, event);
  assert.equal(active.state, 'open');
  const removed = store.enqueue(3700);
  store.claimScan(3700);
  store.finishScan(removed, 3700, { services: {} }, []);
  assert.equal(store.event(active.id).evidence.observation.reason, 'rule_removed');
  assert.equal(store.event(active.id).assessment, 'unknown');

  const later = 2 * 86400000;
  store.prune(later);
  assert.equal(store.event(event).timeline.length, 5);
  assert.throws(() => store.scan(failed), /scan not found/);
  let delivery;
  while ((delivery = store.claimDelivery(later))) store.finishDelivery(delivery.id, later, { status: 'confirmed' });
  store.prune(later);
  assert.throws(() => store.event(event), /event not found/);
  assert.equal(store.event(active.id).state, 'open');
});

test('watch CLI persists manual and interval scans across restart and exposes collector failures', { skip: !live }, async t => {
  const { path, collector } = sandbox(t);
  const command = read(path, 'check');
  assert.equal(command.status, 'queued');
  let watcher = start(path);
  try {
    const manual = await until(() => {
      const record = read(path, 'status', '--scan', String(command.scan_id));
      return record.status === 'succeeded' && record;
    }, 'manual scan');
    assert.equal(manual.kind, 'manual');
    assert.equal(manual.observations.dns.reason, 'network_disabled');
    assert.deepEqual(read(path, 'status').deliveries, {});
    await until(() => read(path, 'status').scans.succeeded === 2, 'scheduled scan');

    const second = cli(path, 'watch');
    assert.equal(second.status, 2, second.stderr);
    assert.match(second.stderr, /already running/);
    assert.equal((await watcher.stop()).code, 0);
    watcher = start(path);
    const afterRestart = read(path, 'check').scan_id;
    await until(() => read(path, 'status').last_success?.id === afterRestart, 'scan after restart');
    writeFileSync(collector, '{}');
    const bad = read(path, 'check').scan_id;
    await until(() => read(path, 'status').last_failure?.id === bad, 'collector failure');
    assert.equal(read(path, 'status', '--scan', String(bad)).error, 'collector_failed');
    writeFileSync(collector, '{"services":[],"network":[]}');
    const resumed = read(path, 'check').scan_id;
    await until(() => read(path, 'status').last_success?.id === resumed, 'successful scan following failure');
    assert.equal(read(path, 'status').recent_scans.filter(scan => scan.kind === 'scheduled').length, 1);
    const injection = cli(path, 'check', '--network');
    assert.equal(injection.status, 2, injection.stderr);
    assert.match(injection.stderr, /invalid watch option/);
  } finally {
    const result = await watcher.stop();
    assert.equal(result.code, 0, result.stderr);
  }
});

test('watch and concurrent check commands initialize one state database and keep every queued scan', { skip: !live }, async t => {
  const { path } = sandbox(t, { missed_runs: 'skip' });
  const watcher = start(path);
  try {
    const exec = promisify(execFile);
    const queued = await Promise.allSettled(Array.from({ length: 8 }, () =>
      exec('./run.sh', ['check', '--config', path], { cwd: root, timeout: 8000 })));
    const jobs = queued.map(result => {
      assert.equal(result.status, 'fulfilled', result.reason?.stderr);
      return JSON.parse(result.value.stdout).scan_id;
    });
    assert.equal(new Set(jobs).size, jobs.length);
    await until(() => (read(path, 'status').scans.succeeded ?? 0) >= jobs.length, 'concurrent manual scans');
    for (const job of jobs) assert.equal(read(path, 'status', '--scan', String(job)).status, 'succeeded');
  } finally {
    const result = await watcher.stop();
    assert.equal(result.code, 0, result.stderr);
  }
});

for (const idempotent of [false, true]) {
  const behavior = idempotent ? 'retries the same key' : 'leaves delivery unknown';
  test('after sending before receipt recovery ' + behavior, { skip: !live }, async t => {
    const messages = [];
    const server = createServer((request, response) => {
      request.setEncoding('utf8');
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        messages.push({ id: request.headers['idempotency-key'], payload: JSON.parse(body) });
        if (messages.length > 1) response.writeHead(204).end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { path } = sandbox(t, {
      missed_runs: 'skip',
      rules: [{ check: 'resources', target: 'memory',
        failures: [{ field: 'available_bytes', below: Number.MAX_SAFE_INTEGER, severity: 'warning' }],
        recovery: [{ field: 'available_bytes', at_least: Number.MAX_SAFE_INTEGER }] }],
      notifications: { mode: 'alert', url: 'http://127.0.0.1:' + server.address().port + '/notice',
        on: ['opened'], idempotent, timeout_seconds: 10 },
    });
    read(path, 'check');
    let watcher = start(path);
    try {
      const message = await until(() => messages[0], 'first notice on loopback');
      assert.equal(message.id, message.payload.delivery_id);
      assert.deepEqual(Object.keys(message.payload),
        ['delivery_id', 'event_id', 'profile', 'transition', 'severity', 'check', 'target', 'observed_at']);
      assert.equal((await watcher.stop('SIGKILL')).signal, 'SIGKILL');
      watcher = start(path);
      if (!idempotent) read(path, 'check');
      const desired = idempotent ? 'confirmed' : 'unknown';
      const delivery = await until(() => {
        const item = read(path, 'status', '--event', String(message.payload.event_id)).deliveries[0];
        return item.status === desired && item;
      }, 'persisted delivery result ' + desired);
      if (!idempotent) {
        await until(() => read(path, 'status').scans.succeeded === 2, 'next manual scan');
        await wait(1100);
      }
      assert.equal(messages.length, idempotent ? 2 : 1);
      assert.equal(delivery.attempts, messages.length);
      assert.ok(messages.every(item => item.id === message.id));
      assert.equal(delivery.http_code, idempotent ? 204 : null);
    } finally {
      const result = await watcher.stop();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      assert.equal(result.code, 0, result.stderr);
    }
  });
}
