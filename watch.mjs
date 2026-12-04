import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fixed, toolNames } from './diag.mjs';
import { assess, loadWatchConfig } from './watch-config.mjs';
import { lockWatcher } from './watch-store.mjs';
import { OpsStore } from './ops-store.mjs';
import { pollWaiting } from './investigation-state.mjs';
import { repairLoop } from './repairs.mjs';
import { publishSignals, receiveSignals } from './signals.mjs';

const exec = promisify(execFile);
const main = fileURLToPath(new URL('./main.mjs', import.meta.url));
const childEnv = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' };

async function pause(ms, signal) {
  try { await wait(ms, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
}

async function scanHost(store, scan, config, signal) {
  const args = [main, 'collect', '--config', config.collector];
  if (config.network) args.push('--network');
  let stdout;
  try {
    ({ stdout } = await exec(process.execPath, args, { signal, env: childEnv, timeout: 50000,
      maxBuffer: 131072, killSignal: 'SIGKILL' }));
  } catch (error) {
    if (!signal.aborted) {
      const reason = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'collection_output_limit'
        : error.killed ? 'collection_timeout' : 'collector_failed';
      store.failScan(scan.id, Date.now(), reason);
    }
    return;
  }
  if (signal.aborted) return;
  let observations;
  try { ({ observations } = JSON.parse(stdout)); }
  catch { /* The collector output is validated below. */ }
  if (!fixed(observations, toolNames) || !toolNames.every(name => {
    const group = observations[name];
    return group && typeof group === 'object' && !Array.isArray(group);
  })) {
    store.failScan(scan.id, Date.now(), 'invalid_collector_report');
    return;
  }
  store.finishScan(scan.id, Date.now(), observations, assess(observations, config.rules));
}

async function scanLoop(store, config, signal) {
  const interval = config.interval_seconds * 1000;
  const slot = now => Math.floor(now / interval) * interval;
  let next = slot(Date.now()) + (config.missed_runs === 'skip' ? interval : 0);
  let nextPrune = 0;
  while (!signal.aborted) {
    const now = Date.now();
    if (now >= next) {
      const scheduledAt = slot(now);
      store.enqueue(now, scheduledAt);
      next = scheduledAt + interval;
    }
    if (now >= nextPrune) {
      store.prune(now);
      nextPrune = now + 86400000;
    }
    const scan = store.claimScan(now);
    if (scan) await scanHost(store, scan, config, signal);
    else await pause(Math.min(1000, next - now), signal);
  }
}

async function postNotification(delivery, config, signal) {
  let response;
  try {
    response = await fetch(config.url, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', 'idempotency-key': delivery.id },
      body: delivery.payload,
      signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeout_seconds * 1000)]),
    });
  } catch (error) {
    return { status: 'unknown', error: signal.aborted ? 'interrupted'
      : error.name === 'TimeoutError' ? 'notification_timeout' : 'notification_transport_error' };
  }
  await response.body?.cancel().catch(() => {});
  if (response.ok) return { status: 'confirmed', httpCode: response.status };
  const httpCode = response.status;
  if (httpCode === 408 || httpCode >= 500) return { status: 'unknown', httpCode, error: 'http_error' };
  const retry = httpCode === 429 && delivery.attempts < config.max_attempts;
  return { status: retry ? 'pending' : 'failed', httpCode, error: 'http_error' };
}

async function deliveryLoop(store, config, signal) {
  while (!signal.aborted) {
    const delivery = store.claimDelivery(Date.now());
    if (delivery) {
      const result = await postNotification(delivery, config, signal);
      store.finishDelivery(delivery.id, Date.now(), result);
    } else await pause(1000, signal);
  }
}

async function operationsLoop(store, config, signal) {
  while (!signal.aborted) {
    const now = Date.now();
    if (config.receiver) {
      store.checkHeartbeats(now);
      store.checkReports(now);
    }
    if (config.digest_seconds) store.makeDigest(now);
    if (config.investigation) pollWaiting(store, now);
    await pause(350, signal);
  }
}

async function watch(config) {
  const unlock = lockWatcher(config.state_dir);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  let store;
  try {
    store = new OpsStore(config);
    store.recover(Date.now());
    const { signal } = controller;
    const loops = [scanLoop(store, config, signal)];
    if (config.notifications.mode === 'alert')
      loops.push(deliveryLoop(store, config.notifications, signal));
    if (config.receiver || config.digest_seconds || config.investigation)
      loops.push(operationsLoop(store, config, signal));
    function addWorker(name, task) {
      loops.push(Promise.resolve().then(task).catch(error => {
        if (signal.aborted) return;
        const codes = { EADDRINUSE: 'address_in_use', EACCES: 'access_denied', ERR_MODULE_NOT_FOUND: 'sdk_unavailable',
          INVALID_CREDENTIAL_FILE: 'invalid_credential_file', DUPLICATE_SOURCE_CREDENTIAL: 'duplicate_source_credential' };
        const status = codes[error.code] ?? 'worker_failed';
        store.worker(name, status);
        console.error(name + ' worker ' + status);
      }));
    }
    if (config.receiver) addWorker('receiver', () => receiveSignals(store, config.receiver, signal));
    if (config.publisher) addWorker('publisher', () => publishSignals(store, config.publisher, signal));
    if (config.investigation) addWorker('investigation', async () => {
      const { investigationLoop } = await import('./investigations.mjs');
      await investigationLoop(store, signal);
    });
    if (config.actions.length || store.get(`SELECT 1 FROM repairs
      WHERE status IN ('proposed', 'approved', 'running', 'verifying') LIMIT 1`))
      addWorker('repairs', () => repairLoop(store, signal));
    try { await Promise.all(loops); }
    finally {
      stop();
      await Promise.allSettled(loops);
    }
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    try { store?.close(); } finally { unlock(); }
  }
}

export async function runWatchCommand(mode, argv) {
  let file, query;
  for (let i = 0; i < argv.length; i += 2) {
    const [option, value] = [argv[i], argv[i + 1]];
    if (option === '--config' && !file && value && !value.startsWith('--')) file = value;
    else if (mode === 'status' && !query && ['--event', '--scan'].includes(option)
        && /^[1-9][0-9]*$/.test(value ?? '') && Number.isSafeInteger(Number(value)))
      query = { kind: option.slice(2), id: Number(value) };
    else throw Error('invalid watch option');
  }
  if (!file) throw Error('watch commands need an explicit config');
  const config = loadWatchConfig(file, mode === 'watch');
  if (mode === 'watch') return watch(config);
  const store = new OpsStore(config, mode === 'status');
  try {
    if (mode === 'check') return { scan_id: store.enqueue(Date.now()), status: 'queued' };
    if (!query) return store.status();
    return query.kind === 'event' ? store.event(query.id) : store.scan(query.id);
  } finally {
    store.close();
  }
}
