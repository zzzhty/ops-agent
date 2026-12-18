import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { modelKeyFile } from '../ops-config.mjs';
import { OpsStore } from '../ops-store.mjs';
import { loadWatchConfig } from '../watch-config.mjs';
import { WatchStore } from '../watch-store.mjs';
import { runOpsCommand } from '../ops-command.mjs';
import { answerInvestigation, cancelInvestigation, enqueueInvestigation, investigationStatus,
  finishInvestigation, inputWaitForTool, nextInvestigation, pollWaiting, refreshForTool } from '../investigation-state.mjs';
import { approveRepair } from '../repairs.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const live = process.platform === 'linux' && process.getuid() !== 0;
const resourceRule = {
  check: 'resources', target: 'root',
  failures: [{ field: 'available_bytes', below: 2, severity: 'warning' }],
  recovery: [{ field: 'available_bytes', at_least: 2 }],
};
const model = {
  provider: 'faux', model: 'test', key_file: 'secret', auto: [], cooldown_seconds: 1,
  timeout_seconds: 30, model_calls_per_request: 5, model_calls_per_day: 22,
};

test('investigation policy does not name the model key', t => {
  const { ...policy } = model;
  delete policy.key_file;
  const work = sandbox(t, { investigation: policy });
  const loaded = loadWatchConfig(work.file, false);
  assert.equal(loaded.investigation.key_file, undefined);
  assert.equal(loaded.investigation.provider, 'faux');
});

test('model key file follows the account config directory', () => {
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };
  try {
    process.env.XDG_CONFIG_HOME = '/tmp/ops-xdg';
    process.env.HOME = '/tmp/ops-home';
    assert.equal(modelKeyFile(), '/tmp/ops-xdg/ops-agent/model.token');
    delete process.env.XDG_CONFIG_HOME;
    assert.equal(modelKeyFile(), '/tmp/ops-home/.config/ops-agent/model.token');
    delete process.env.HOME;
    assert.throws(() => modelKeyFile(), error => error.code === 'INVALID_CREDENTIAL_FILE');
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

function sandbox(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'continuous-ops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { profile: 'edge', collector: 'collector.json', state_dir: 'state',
    interval_seconds: 31536000, missed_runs: 'skip', retention_days: 30, rules: [resourceRule], ...overrides };
  const file = join(dir, 'watch.json');
  writeFileSync(join(dir, 'collector.json'), '{"services":[],"network":[]}');
  writeFileSync(join(dir, 'secret'), 'loopback-test-token', { mode: 0o600 });
  const save = () => writeFileSync(file, JSON.stringify(config));
  save();
  return { file, config, save, dir, db: join(dir, 'state', 'ops.sqlite') };
}

function processFor(t, args) {
  const child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-3000); });
  const closed = once(child, 'exit').then(([code, signal]) => ({ code, signal, errors }));
  const stop = async (signal = 'SIGTERM') => {
    child.kill(signal);
    return closed;
  };
  t.after(() => stop('SIGKILL'));
  return { stop, closed };
}

function watcher(t, file) { return processFor(t, ['main.mjs', 'watch', '--config', file]); }

function cli(work, ...args) {
  const result = spawnSync(process.execPath, ['main.mjs', ...args, '--config', work.file],
    { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout);
}

function inspect(work, read) {
  const store = new OpsStore(loadWatchConfig(work.file, false), true);
  try { return read(store); } finally { store.close(); }
}

async function until(check, description, timeout = 12000) {
  const end = Date.now() + timeout;
  do {
    const value = check();
    if (value) return value;
    await sleep(40);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for ' + description);
}

async function listenPort() {
  const temp = createServer();
  await new Promise((resolve, reject) => {
    temp.once('error', reject);
    temp.listen(0, '127.0.0.1', resolve);
  });
  const port = temp.address().port;
  await new Promise((resolve, reject) => temp.close(error => error ? reject(error) : resolve()));
  return port;
}

function seed(work, assessment = 'failure', stamp = Date.now(), target = 'root') {
  const store = new OpsStore(loadWatchConfig(work.file));
  try {
    return store.transaction(() => store.recordEvidence(0, stamp,
      { check: 'resources', target, assessment, severity: 'warning',
        observation: { status: 'ok', available_bytes: assessment === 'healthy' ? 10 : 1 } }));
  } finally { store.close(); }
}

test('authenticated alerts normalize and deduplicate while a separate watcher detects remote loss and recovery',
  { skip: !live }, async t => {
    const port = await listenPort();
    const hub = sandbox(t, { profile: 'hub', rules: [], receiver: { port, sources: [
      { id: 'agent', token_file: 'secret', hosts: ['edge'], kinds: ['heartbeat', 'report'], heartbeat_timeout_seconds: 3 },
      { id: 'alerts', token_file: 'alerts-secret', hosts: ['edge'], kinds: ['alert'] },
    ] } });
    const remote = sandbox(t, { interval_seconds: 3600, missed_runs: 'latest', rules: [{ ...resourceRule,
      failures: [{ field: 'available_bytes', below: Number.MAX_SAFE_INTEGER, severity: 'critical' }] }],
    publisher: { url: 'http://127.0.0.1:' + port + '/signals/agent', token_file: 'secret', interval_seconds: 1 } });
    writeFileSync(join(hub.dir, 'alerts-secret'), 'alert-source-token', { mode: 0o600 });
    const sink = watcher(t, hub.file);
    await until(() => existsSync(hub.db) && inspect(hub, store =>
      store.status().workers?.some(item => item.name === 'receiver' && item.status === 'listening')), 'receiver listening');
    const post = (source, packet, token = source === 'alerts' ? 'alert-source-token' : 'loopback-test-token') =>
      fetch('http://127.0.0.1:' + port + '/signals/' + source, {
      method: 'POST', body: JSON.stringify(packet), headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    });
    const at = Date.now();
    const packet = { id: 'delivery-alert', kind: 'alert', host: 'edge', observed_at: at, check: 'services',
      target: 'web', status: 'firing', severity: 'warning', code: 'web_down' };
    assert.equal((await post('alerts', packet, 'wrong')).status, 401);
    assert.equal((await post('alerts', packet, 'loopback-test-token')).status, 401);
    assert.equal((await post('alerts', { ...packet, host: 'other' })).status, 403);
    assert.equal((await post('agent', packet)).status, 403);
    assert.equal((await post('alerts', { ...packet, command: '/bin/false' })).status, 400);
    assert.equal(inspect(hub, store => store.status().events.length), 0);
    assert.equal((await post('alerts', packet)).status, 202);
    assert.equal((await post('alerts', { ...packet })).status, 200);
    assert.equal((await post('alerts', { ...packet, code: 'different' })).status, 409);
    const external = cli(hub, 'status').events[0].id;
    const recovery = { ...packet, id: 'delivery-recovery', observed_at: at + 2,
      status: 'resolved', severity: undefined, code: 'web_up' };
    assert.equal((await post('alerts', recovery)).status, 202);
    assert.equal((await post('alerts', { ...packet, id: 'late', observed_at: at + 1 })).status, 202);
    assert.deepEqual(cli(hub, 'status', '--event', String(external)).timeline.map(row => row.transition), ['opened', 'resolved']);

    let agent = watcher(t, remote.file);
    const remoteIssue = await until(() => inspect(hub, store => store.status().events.find(row =>
      row.source === 'agent' && row.check_name === 'resources' && row.state === 'open')), 'remote disk observation');
    assert.equal((await agent.stop('SIGKILL')).signal, 'SIGKILL');
    const offline = await until(() => inspect(hub, store => store.status().events.find(row =>
      row.host === 'edge' && row.check_name === 'host' && row.state === 'open')), 'hub detects lost heartbeat');
    agent = watcher(t, remote.file);
    await until(() => inspect(hub, store => store.event(offline.id).state === 'resolved'), 'hub sees restored heartbeat');
    assert.equal(cli(hub, 'status', '--event', String(remoteIssue.id)).state, 'open');
    assert.equal((await agent.stop()).code, 0);
    assert.equal((await sink.stop()).code, 0);
  });

test('maintenance and acknowledgement preserve observations, with scoped history and deployment references in a digest period', t => {
  const work = sandbox(t, { profile: 'hub', digest_seconds: 10, investigation: { ...model, auto: ['opened', 'evidence_changed'] },
    receiver: { port: 10001, sources: [{ id: 'alerts', token_file: 'secret', hosts: ['edge', 'db'], kinds: ['alert', 'change'] }] },
    notifications: { mode: 'alert', url: 'http://127.0.0.1:1/hook', on: ['opened', 'resolved', 'reminder'], reminder_seconds: 1 },
    maintenance: [{ scope: { host: 'edge' }, starts_at: 100000, ends_at: 200000 }],
    topology: [
      { id: 'frontend', scope: { host: 'edge', check: 'services', target: 'web' }, depends_on: ['database'] },
      { id: 'database', scope: { host: 'db', check: 'services', target: 'db' }, depends_on: [] },
    ],
    runbooks: [{ id: 'web', scope: { host: 'edge', target: 'web' }, file: 'web.md' },
      { id: 'db', scope: { host: 'db' }, file: 'db.md' }],
  });
  writeFileSync(join(work.dir, 'web.md'), 'Check the documented frontend state.');
  writeFileSync(join(work.dir, 'db.md'), 'Database-only runbook.');
  const store = new OpsStore(loadWatchConfig(work.file));
  t.after(() => store.close());
  const source = store.config.receiver.sources[0];
  const alert = (id, at, state, received = at) => store.acceptSignal(source, { id, kind: 'alert', host: 'edge',
    observed_at: at, check: 'services', target: 'web', assessment: state,
    ...(state === 'failure' ? { severity: 'warning' } : {}), observation: { status: 'ok', reason: state },
  }, received);
  alert('first', 101000, 'failure');
  const first = store.status().events[0].id;
  alert('first-recovered', 102000, 'healthy');
  assert.equal(store.event(first).state, 'resolved');
  assert.deepEqual(store.event(first).deliveries.map(item => item.status), ['suppressed', 'suppressed']);
  store.makeDigest(110000);
  assert.deepEqual(store.digest().report.changes.map(item => item.transition), ['resolved', 'opened']);
  assert.equal(store.digest().report.notifications[0].status, 'suppressed');

  store.acceptSignal(source, { id: 'db-deploy', kind: 'change', host: 'db', observed_at: 201000,
    service: 'database', change: 'deploy', reference: 'deploy-134' }, 201010);
  alert('next', 201200, 'failure');
  const next = store.status().events[0].id;
  const notice = store.event(next).deliveries[0];
  assert.equal(notice.status, 'pending');
  assert.equal(store.acknowledge(notice.id, 201300).acknowledged_at, 201300);
  alert('repeat', 203000, 'failure');
  assert.equal(store.event(next).deliveries.length, 1);
  assert.equal(store.event(next).state, 'open');
  assert.equal(store.event(next).investigations.length, 1);

  const evidence = store.evidencePacket(next);
  assert.ok(evidence.some(item => item.id === 'runbook:web'));
  assert.ok(!evidence.some(item => item.id === 'runbook:db'));
  const { links, changes, history } = store.report(next);
  assert.deepEqual(links.map(link => link.id), ['topology:frontend', 'topology:database']);
  assert.deepEqual(changes.map(item => item.id), ['change:alerts:db-deploy']);
  assert.deepEqual(history.map(item => item.id), ['history:' + first]);
  alert('next-recovered', 203500, 'healthy');
  assert.equal(store.report()[0].occurrences, 2);
  // A late delivery belongs to the period in which it changed the stored state.
  alert('last', 204000, 'failure', 240000);
  store.makeDigest(250000);
  assert.equal(store.digest().report.changes[0].recorded_at, 240000);
});

test('the incident cursor replays committed progress across readers without copying private text', t => {
  const work = sandbox(t, { investigation: model });
  const at = 10_000;
  const event = seed(work, 'failure', at);
  const read = (after, limit) => runOpsCommand([
    'timeline', '--config', work.file, '--event', String(event), '--after', String(after),
    '--limit', String(limit),
  ]);
  const page = read(0, 1);
  assert.equal(page.event.id, event);
  assert.equal(page.entries[0].state, 'opened');
  assert.equal(page.has_more, false);

  const other = seed(work, 'failure', at + 1, 'home');
  assert.notEqual(other, event);
  const store = new OpsStore(loadWatchConfig(work.file));
  const input = { question: 'DO_NOT_COPY_QUESTION' };
  let job;
  try {
    const admit = () => store.transaction(() =>
      enqueueInvestigation(store, event, 'operator-test', input, at + 2));
    job = admit();
    assert.deepEqual(admit(), job);
    const running = nextInvestigation(store, at + 3);
    assert.equal(running.id, job.investigation_id);
    const ask = () => inputWaitForTool(store, running, 23, {
      kind: 'operator', question: 'DO_NOT_COPY_INTERNAL_QUESTION',
    }, at + 4);
    assert.deepEqual(ask(), ask());
    answerInvestigation(store, running.id, 'DO_NOT_COPY_ANSWER', at + 5);
    answerInvestigation(store, running.id, 'DO_NOT_COPY_DUPLICATE', at + 6);
    finishInvestigation(store, running.id, { status: 'completed', result: { summary: 'DO_NOT_COPY_MODEL' } }, at + 7);
    assert.throws(() => store.transaction(() => {
      enqueueInvestigation(store, event, 'rolled-back', {}, at + 8);
      throw Error('rolled back');
    }), /rolled back/);
  } finally { store.close(); }

  const first = read(page.next_cursor, 2);
  assert.equal(first.has_more, true);
  const rest = read(first.next_cursor, 10);
  assert.equal(rest.has_more, false);
  assert.deepEqual([...first.entries, ...rest.entries].map(row => [row.kind, row.state]), [
    ['investigation', 'queued'], ['investigation', 'running'], ['input', 'waiting'],
    ['input', 'received'], ['investigation', 'completed'],
  ]);
  assert.ok([...first.entries, ...rest.entries].every(row => row.investigation_id === job.investigation_id));
  assert.doesNotMatch(JSON.stringify([first, rest]), /DO_NOT_COPY/);
  assert.deepEqual(read(page.next_cursor, 2), first);
  assert.equal(read(rest.next_cursor, 10).next_cursor, rest.next_cursor);
  assert.deepEqual(read(rest.next_cursor, 10).entries, []);
  // Compare the CLI's JSON wire values, not the prototypes of SQLite rows.
  if (live) assert.deepEqual(cli(work, 'ops', 'timeline', '--event', String(event),
    '--after', String(first.next_cursor), '--limit', '10'), JSON.parse(JSON.stringify(rest)));
  for (const [flag, value] of [['--after', -1], ['--limit', 0], ['--limit', 101]]) {
    assert.throws(() => runOpsCommand(['timeline', '--config', work.file, '--event',
      String(event), flag, String(value)]), /invalid/);
  }
});

test('a cancellation in flight is not reported as completed until the worker settles', t => {
  const work = sandbox(t, { investigation: model });
  const at = 20_000;
  const id = seed(work, 'failure', at);
  const command = (...args) => runOpsCommand([...args, '--config', work.file]);
  const job = command('ask', '--event', String(id), '--request', 'cancel-test');
  const store = new OpsStore(loadWatchConfig(work.file));
  t.after(() => store.close());
  const running = nextInvestigation(store, at + 1);
  assert.equal(running.id, job.investigation_id);
  const cancel = () => command('cancel', '--investigation', String(running.id));
  const read = (after = 0) => command('timeline', '--event', String(id), '--after', String(after));
  assert.equal(cancel().status, 'running');
  assert.equal(cancel().status, 'running');
  const before = read();
  assert.deepEqual(before.entries.filter(row => row.kind === 'investigation').map(row => row.state),
    ['queued', 'running', 'cancel_requested']);
  finishInvestigation(store, running.id, { status: 'completed' }, Date.now());
  assert.deepEqual(read(before.next_cursor).entries.map(row => row.state), ['cancelled']);
});

test('P0 state migrates in place and a copied database preserves completed events and all waiting investigation inputs', t => {
  const work = sandbox(t, { investigation: model,
    notifications: { mode: 'alert', url: 'http://127.0.0.1:1/hook', on: ['opened'] },
    receiver: { port: 10001, sources: [
    { id: 'ci', token_file: 'secret', hosts: ['edge'], kinds: ['result'] },
  ] } });
  // Create the on-disk event/timeline shape used before host and source were added.
  const store = new WatchStore(loadWatchConfig(work.file));
  const at = Date.now();
  const evidence = { check: 'resources', target: 'root', assessment: 'failure', severity: 'warning',
    observation: { status: 'ok', available_bytes: 1 } };
  const completed = store.transaction(() => {
    const event = store.recordEvidence(0, at - 10000, evidence);
    store.recordEvidence(0, at - 9000, { ...evidence, assessment: 'healthy' });
    return event;
  });
  const current = store.transaction(() => store.recordEvidence(0, at - 8000, evidence));
  store.close();
  const old = new DatabaseSync(work.db);
  old.exec(`DROP INDEX open_event;
    ALTER TABLE events DROP COLUMN host;
    ALTER TABLE events DROP COLUMN source;
    CREATE UNIQUE INDEX open_event ON events(check_name, target) WHERE state = 'open';
    ALTER TABLE deliveries DROP COLUMN acknowledged_at;
    DROP INDEX timeline_recorded;
    ALTER TABLE timeline DROP COLUMN recorded_at;`);
  old.close();

  const migrated = new OpsStore(loadWatchConfig(work.file));
  assert.equal(migrated.event(completed).host, 'edge');
  assert.equal(migrated.event(completed).source, 'local');
  assert.equal(migrated.event(completed).state, 'resolved');
  assert.equal(migrated.event(completed).timeline[0].recorded_at, at - 10000);
  assert.equal(migrated.event(completed).deliveries[0].status, 'pending');
  const request = (id, waitKind, input = {}) => migrated.transaction(() => enqueueInvestigation(migrated,
    current, id, { waitKind, waitSeconds: 15, ...input }, at));
  const operator = request('operator-reply', 'operator');
  const result = request('ci-result', 'result', { waitSource: 'ci' });
  const observation = request('fresh-data', 'observation', { refresh: true });
  const expiry = request('expiry', 'operator', { waitSeconds: 1 });
  const cancel = request('cancel', 'operator');
  assert.equal(request('operator-reply', 'operator').investigation_id, operator.investigation_id);
  migrated.close();

  const clone = join(work.dir, 'clone');
  cpSync(join(work.dir, 'state'), clone, { recursive: true });
  chmodSync(clone, 0o700);
  const resumed = new OpsStore({ ...loadWatchConfig(work.file), state_dir: clone });
  t.after(() => resumed.close());
  assert.equal(resumed.event(completed).state, 'resolved');
  assert.equal(investigationStatus(resumed, operator.investigation_id).status, 'waiting');
  answerInvestigation(resumed, operator.investigation_id, 'Operator observed a restart.', at + 500);
  answerInvestigation(resumed, operator.investigation_id, 'duplicate answer', at + 501);
  assert.equal(investigationStatus(resumed, operator.investigation_id).wake.data.answer, 'Operator observed a restart.');
  answerInvestigation(resumed, expiry.investigation_id, 'too late', at + 1500);
  cancelInvestigation(resumed, cancel.investigation_id, at + 1500);
  const source = resumed.config.receiver.sources[0];
  const packet = { host: 'edge', id: 'ci-45', observed_at: at + 1500, kind: 'result',
    investigation_id: result.investigation_id, outcome: 'success', reference: 'ci-45' };
  assert.equal(resumed.acceptSignal(source, packet, at + 1500), 'accepted');
  assert.equal(resumed.acceptSignal(source, packet, at + 1501), 'duplicate');
  const scan = resumed.claimScan(at + 2000);
  assert.equal(scan.id, observation.scan_id);
  const sample = { ...evidence, assessment: 'healthy', observation: { status: 'ok', available_bytes: 60 } };
  resumed.finishScan(scan.id, at + 2001, { resources: { root: sample.observation } }, [sample]);
  pollWaiting(resumed, at + 2200);
  assert.equal(investigationStatus(resumed, observation.investigation_id).wake.observed_at, at + 2001);
  assert.equal(investigationStatus(resumed, result.investigation_id).wake.id, 'signal:ci:ci-45');
  assert.equal(investigationStatus(resumed, expiry.investigation_id).status, 'timed_out');
  assert.equal(investigationStatus(resumed, cancel.investigation_id).status, 'cancelled');

  // SDK task IDs are journal-local. Identical IDs from two jobs own different scans.
  const firstJob = investigationStatus(resumed, operator.investigation_id);
  const secondJob = investigationStatus(resumed, result.investigation_id);
  assert.equal(refreshForTool(resumed, firstJob, 13, at + 2500), null);
  assert.equal(refreshForTool(resumed, secondJob, 13, at + 2500), null);
  const firstScan = investigationStatus(resumed, firstJob.id).refreshes[0].scan_id;
  const secondScan = investigationStatus(resumed, secondJob.id).refreshes[0].scan_id;
  assert.notEqual(firstScan, secondScan);
  assert.equal(resumed.claimScan(at + 2600).id, firstScan);
  resumed.finishScan(firstScan, at + 2601, { resources: { root: sample.observation } }, [sample]);
  assert.equal(refreshForTool(resumed, firstJob, 13, at + 2602).observed_at, at + 2601);
  assert.equal(refreshForTool(resumed, secondJob, 13, at + 2602), null);
});

const fauxWorker = `
  import { writeFileSync } from 'node:fs';
  import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
  import { investigationLoop } from './investigations.mjs';
  import { loadWatchConfig } from './watch-config.mjs';
  import { OpsStore } from './ops-store.mjs';
  const [file, mode, marker] = process.argv.slice(1);
  const store = new OpsStore(loadWatchConfig(file));
  const controller = new AbortController();
  process.on('SIGTERM', () => controller.abort());
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'test' }] });
  const stall = () => {
    writeFileSync(marker, String(Date.now()));
    return new Promise(() => {});
  };
  const found = transcript => {
    const tool = transcript.messages.findLast(message => message.role === 'toolResult');
    const data = JSON.parse(tool?.content[0].text ?? transcript.messages.find(message => message.role === 'user').content);
    const evidence = Array.isArray(data.evidence) ? data.evidence[0] : data.evidence;
    return fauxAssistantMessage(JSON.stringify({ summary: String(data.read_at ?? Date.now()),
      citations: [evidence.id], inconclusive: false }));
  };
  if (mode === 'model') faux.setResponses([stall]);
  else if (mode === 'tool') faux.setResponses([fauxAssistantMessage(fauxToolCall('read_event', {}), { stopReason: 'toolUse' })]);
  else if (mode === 'park') faux.setResponses([
    fauxAssistantMessage(fauxToolCall('wait_for_input', { kind: 'operator', question: 'Is the path active?' }),
      { stopReason: 'toolUse' })]);
  else if (mode === 'error') faux.setResponses([fauxAssistantMessage('provider error',
    { stopReason: 'error', errorMessage: 'invalid key loopback-test-token' })]);
  else if (mode === 'invalid') faux.setResponses([fauxAssistantMessage('{"summary":"unsupported","citations":["forged"],"inconclusive":false}')]);
  else faux.setResponses([found]);
  try {
    await investigationLoop(store, controller.signal, { provider: faux.provider, beforeRead: mode === 'tool' ? stall : undefined });
  } finally { store.close(); }
`;

test('the native Pi journal resumes an interrupted model and a replayable tool with the same submission and bounded calls',
  { skip: !live }, async t => {
    const work = sandbox(t, { investigation: { ...model, model_calls_per_day: 4 } });
    const event = seed(work);
    const args = ['ops', 'ask', '--event', String(event), '--request', 'restore', '--question', 'What happened?'];
    const job = cli(work, ...args).investigation_id;
    assert.equal(cli(work, ...args).investigation_id, job);
    const state = () => inspect(work, store => investigationStatus(store, job));
    const start = (mode, marker) => processFor(t, ['--input-type=module', '-e', fauxWorker, work.file, mode, marker]);
    const modelMarker = join(work.dir, 'model-called');
    let child = start('model', modelMarker);
    await until(() => existsSync(modelMarker) && state().submission_id, 'first model request begins');
    const origin = state();
    assert.equal((await child.stop('SIGKILL')).signal, 'SIGKILL');
    const toolMarker = join(work.dir, 'tool-called');
    child = start('tool', toolMarker);
    await until(() => {
      assert.equal(state().finished_at, null, JSON.stringify(state()));
      return existsSync(toolMarker);
    }, 'resumed model starts observation tool');
    assert.equal((await child.stop('SIGKILL')).signal, 'SIGKILL');
    child = start('answer', '');
    const result = await until(() => {
      const stateNow = state();
      return stateNow.finished_at && stateNow;
    }, 'original investigation settles after tool restart');
    assert.equal(result.conversation_id, origin.conversation_id);
    assert.equal(result.submission_id, origin.submission_id);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.model_calls, 3);
    assert.deepEqual(result.packet, origin.packet);
    assert.equal(result.result.evidence[0].observed_at, result.packet[0].observed_at);
    assert.ok(Number(result.result.summary) > Number(readFileSync(toolMarker, 'utf8')));
    assert.equal((await child.stop()).code, 0);

    const bad = cli(work, 'ops', 'ask', '--event', String(event), '--request', 'invalid').investigation_id;
    child = start('invalid', '');
    const invalid = await until(() => inspect(work, store => {
      const stateNow = investigationStatus(store, bad);
      return stateNow.finished_at && stateNow;
    }), 'unsupported citations are processed');
    assert.equal(invalid.status, 'inconclusive');
    assert.equal(invalid.error, 'invalid_model_evidence');
    const excess = cli(work, 'ops', 'ask', '--event', String(event), '--request', 'over-budget').investigation_id;
    const exhausted = await until(() => inspect(work, store => {
      const stateNow = investigationStatus(store, excess);
      return stateNow.finished_at && stateNow;
    }), 'daily request limit produces a terminal result');
    assert.equal(exhausted.error, 'model_budget_exhausted', JSON.stringify(exhausted));
    assert.equal(exhausted.model_calls, 0);
    assert.equal((await child.stop()).code, 0);
  });

test('a parked Pi tool accepts one operator answer across restart and sanitizes provider failures',
  { skip: !live }, async t => {
    const work = sandbox(t, { investigation: model });
    const event = seed(work);
    const ask = (request = 'park') => cli(work, 'ops', 'ask', '--event', String(event),
      '--request', request).investigation_id;
    const id = ask();
    const state = job => inspect(work, store => investigationStatus(store, job));
    const start = mode => processFor(t, ['--input-type=module', '-e', fauxWorker, work.file, mode, '']);
    let child = start('park');
    const wait = await until(() => state(id).tool_waits[0], 'Pi tool registers an operator question');
    assert.equal(wait.question, 'Is the path active?');
    assert.equal((await child.stop('SIGKILL')).signal, 'SIGKILL');
    cpSync(join(work.dir, 'state'), join(work.dir, 'clone'), { recursive: true });
    work.config.state_dir = 'clone';
    work.db = join(work.dir, 'clone', 'ops.sqlite');
    work.save();
    cli(work, 'ops', 'answer', '--investigation', String(id), '--text', 'Host operator confirmed reachability.');
    cli(work, 'ops', 'answer', '--investigation', String(id), '--text', 'unrelated duplicate');
    assert.equal(state(id).tool_waits[0].evidence.data.answer, 'Host operator confirmed reachability.');
    child = start('answer');
    const completed = await until(() => {
      const job = state(id);
      return job.finished_at && job;
    }, 'parked tool resumes with the operator answer');
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    assert.equal(completed.model_calls, 2);
    assert.equal(completed.result.evidence[0].id, 'operator:' + id);
    assert.equal((await child.stop()).code, 0);
    const original = new DatabaseSync(join(work.dir, 'state', 'ops.sqlite'), { readOnly: true });
    try { assert.equal(original.prepare('SELECT evidence FROM investigation_tool_waits').get().evidence, null); }
    finally { original.close(); }

    const failed = ask('provider-error');
    child = start('error');
    await until(() => state(failed).finished_at, 'provider failure recorded');
    assert.equal(state(failed).error, 'model_error');
    assert.equal(cli(work, 'status', '--event', String(event)).state, 'open');
    assert.equal((await child.stop()).code, 0);
    const journal = readFileSync(join(work.dir, 'clone', 'investigations', failed + '.sqlite'));
    assert.equal(journal.includes(Buffer.from('loopback-test-token')), false);
  });

test('local approvals bind exact argv, expire, verify separately and never repeat uncertain commands',
  { skip: !live }, async t => {
    const work = sandbox(t);
    const action = { id: 'local-fix', check: 'resources', target: 'root', executable: '/bin/sh',
      args: [join(work.dir, 'action.sh'), join(work.dir, 'execution')], timeout_seconds: 20, approval_seconds: 60 };
    work.config.actions = [action];
    work.save();
    writeFileSync(action.args[0], 'printf "%s\\n" "$$" >> "$1"\n');
    const event = seed(work);
    const request = key => cli(work, 'ops', 'propose', '--event', String(event), '--action', action.id, '--request', key);
    const approve = id => cli(work, 'ops', 'approve', '--repair', String(id));
    const status = id => inspect(work, store => store.get('SELECT * FROM repairs WHERE id = ?', id));
    const change = request('changed');
    action.args.push('different');
    work.save();
    assert.equal(approve(change.id).status, 'invalidated');
    assert.equal(existsSync(action.args[1]), false);
    action.args.pop();
    work.save();

    const drift = request('drift-before-dispatch');
    assert.equal(approve(drift.id).status, 'approved');
    action.args.push('new-argument');
    work.save();
    let watch = watcher(t, work.file);
    await until(() => status(drift.id).status === 'invalidated', 'started watcher rejects changed approved argv');
    assert.equal(existsSync(action.args[1]), false);
    assert.equal((await watch.stop()).code, 0);
    action.args.pop();
    work.save();

    const expires = request('expires');
    const direct = new OpsStore(loadWatchConfig(work.file));
    try { assert.equal(approveRepair(direct, expires.id, expires.expires_at).status, 'expired'); }
    finally { direct.close(); }

    const normal = request('valid');
    assert.deepEqual(normal.plan.args, action.args);
    assert.equal(request('valid').id, normal.id);
    assert.equal(approve(normal.id).status, 'approved');
    watch = watcher(t, work.file);
    await until(() => status(normal.id).status === 'verified', 'approved action independently verified');
    assert.equal(readFileSync(action.args[1], 'utf8').trim().split('\n').length, 1);
    const audit = cli(work, 'ops', 'repair', '--repair', String(normal.id));
    assert.deepEqual(audit.audit.map(row => row.status), ['proposed', 'approved', 'running', 'verifying', 'verified']);
    assert.equal(audit.verification.evidence.assessment, 'healthy');
    assert.equal(cli(work, 'status', '--scan', String(audit.scan_id)).kind, 'manual');
    assert.equal((await watch.stop()).code, 0);

    writeFileSync(action.args[0], 'printf "%s\\n" "$$" >> "$1"\nexec /bin/sleep 18\n');
    const again = seed(work);
    const planned = cli(work, 'ops', 'propose', '--event', String(again), '--action', action.id, '--request', 'interrupt');
    approve(planned.id);
    watch = watcher(t, work.file);
    const lingering = await until(() => {
      const ids = readFileSync(action.args[1], 'utf8').trim().split('\n');
      return ids.length === 2 && Number(ids[1]);
    }, 'interrupted action dispatched once');
    try { assert.equal((await watch.stop('SIGKILL')).signal, 'SIGKILL'); }
    finally { try { process.kill(lingering, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    watch = watcher(t, work.file);
    await until(() => status(planned.id).status === 'unknown', 'interrupted action remains unknown after startup');
    assert.equal(approve(planned.id).status, 'unknown');
    assert.equal(cli(work, 'ops', 'verify', '--repair', String(planned.id)).status, 'verifying');
    await until(() => status(planned.id).status === 'verified', 'operator obtains independent verification');
    assert.equal(status(planned.id).execution, 'unknown');
    assert.equal(readFileSync(action.args[1], 'utf8').trim().split('\n').length, 2);
    assert.equal((await watch.stop()).code, 0);
  });
