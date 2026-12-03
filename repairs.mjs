import { execFile } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { loadConfig } from './diag.mjs';
import { assess, loadWatchConfig } from './watch-config.mjs';

const exec = promisify(execFile);
export const actionSchema = `
  CREATE TABLE IF NOT EXISTS repairs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER NOT NULL REFERENCES events(id),
    request_id TEXT NOT NULL, action_id TEXT NOT NULL, plan TEXT NOT NULL, status TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, approved_at INTEGER, approved_uid INTEGER,
    started_at INTEGER, finished_at INTEGER, execution TEXT, scan_id INTEGER, verification TEXT, error TEXT,
    UNIQUE (event_id, request_id)
  );
  CREATE INDEX IF NOT EXISTS repair_queue ON repairs(status, id);
  CREATE TABLE IF NOT EXISTS repair_audit (
    id INTEGER PRIMARY KEY, repair_id INTEGER NOT NULL REFERENCES repairs(id),
    status TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT, scan_id INTEGER
  );
`;

function validationPlan(config, event) {
  if (event.host !== config.profile || event.source !== 'local') return null;
  const rule = config.rules.find(rule => rule.check === event.check_name && rule.target === event.target);
  if (!rule) return null;
  const collector = loadConfig(config.collector);
  const target = rule.check === 'services' ? collector.services.find(item => item.label === rule.target)
    : ['https', 'dns'].includes(rule.check) ? collector.network.find(item => item.label === rule.target)
      : rule.target;
  if (!target || (['https', 'dns'].includes(rule.check) && !config.network)) return null;
  return { validation_rule: rule, collector: config.collector,
    validation_target: target, network: config.network };
}

function actionPlan(config, event, actionId) {
  const action = config.actions.find(item => item.id === actionId
    && item.check === event.check_name && item.target === event.target);
  const validation = action && validationPlan(config, event);
  if (!validation) return null;
  const { executable, args, timeout_seconds, approval_seconds } = action;
  return { host: event.host, check: action.check, target: action.target, executable, args,
    timeout_seconds, approval_seconds, ...validation };
}

function unknownRepair(store, event, after = null) {
  return store.get(`SELECT r.id FROM repairs r JOIN events e ON e.id = r.event_id
    WHERE e.host = ? AND e.source = 'local' AND e.check_name = ? AND e.target = ?
      AND r.execution = 'unknown' AND (r.status IN ('unknown', 'verifying') OR r.finished_at >= ?) LIMIT 1`,
  event.host, event.check_name, event.target, after);
}

function audit(store, id, status, now, reason = null, scan = null) {
  store.run('INSERT INTO repair_audit (repair_id, status, at, reason, scan_id) VALUES (?, ?, ?, ?, ?)',
    id, status, now, reason, scan);
}

function record(store, id) {
  const item = store.get('SELECT * FROM repairs WHERE id = ?', id);
  if (!item) throw Error('repair not found');
  return item;
}

export function repairStatus(store, id) {
  const item = record(store, id);
  return { ...item, plan: JSON.parse(item.plan), verification: JSON.parse(item.verification),
    audit: store.all('SELECT status, at, reason, scan_id FROM repair_audit WHERE repair_id = ? ORDER BY id', id) };
}

export function proposeRepair(store, eventId, actionId, requestId, now) {
  return store.transaction(() => {
    const existing = store.get('SELECT * FROM repairs WHERE event_id = ? AND request_id = ?', eventId, requestId);
    if (existing) {
      if (existing.action_id !== actionId) throw Error('repair request ID already names another action');
      return repairStatus(store, existing.id);
    }
    const event = store.eventRecord(eventId);
    const plan = actionPlan(store.config, event, actionId);
    if (!plan) throw Error('action is outside the configured local event scope');
    if (event.state !== 'open' || event.assessment !== 'failure') throw Error('repair needs an open event with failure evidence');
    if (unknownRepair(store, event)) throw Error('verify the unknown repair before requesting a repeat');
    const id = store.get(`INSERT INTO repairs (event_id, request_id, action_id, plan, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'proposed', ?, ?) RETURNING id`, eventId, requestId, actionId,
    JSON.stringify(plan), now, now + plan.approval_seconds * 1000).id;
    audit(store, id, 'proposed', now);
    return repairStatus(store, id);
  });
}

function validity(store, item, config, now) {
  if (now >= item.expires_at) return { status: 'expired', reason: 'approval_expired' };
  const event = store.eventRecord(item.event_id);
  if (event.state !== 'open' || event.assessment !== 'failure')
    return { status: 'invalidated', reason: 'event_changed' };
  if (unknownRepair(store, event, item.approved_at))
    return { status: 'invalidated', reason: 'approval_precedes_uncertain_execution' };
  let current;
  try { current = config && actionPlan(config, event, item.action_id); }
  catch { return { status: 'invalidated', reason: 'action_configuration_unavailable' }; }
  if (!current || !isDeepStrictEqual(JSON.parse(item.plan), current))
    return { status: 'invalidated', reason: 'action_plan_changed' };
  return null;
}

function terminate(store, id, status, now, reason, scan = null) {
  store.run('UPDATE repairs SET status = ?, error = ?, finished_at = ? WHERE id = ?', status, reason, now, id);
  audit(store, id, status, now, reason, scan);
}

export function approveRepair(store, id, now) {
  return store.transaction(() => {
    const item = record(store, id);
    if (item.status === 'proposed' || item.status === 'approved') {
      const invalid = validity(store, item, store.config, now);
      if (invalid) terminate(store, id, invalid.status, now, invalid.reason);
      else if (item.status === 'proposed') {
        store.run("UPDATE repairs SET status = 'approved', approved_at = ?, approved_uid = ? WHERE id = ?",
          now, process.getuid(), id);
        audit(store, id, 'approved', now);
      }
    }
    return repairStatus(store, id);
  });
}

export function recoverRepairs(store, now) {
  store.transaction(() => {
    for (const item of store.all("SELECT id FROM repairs WHERE status = 'running'")) {
      store.run("UPDATE repairs SET execution = 'unknown' WHERE id = ?", item.id);
      terminate(store, item.id, 'unknown', now, 'execution_interrupted');
    }
  });
}

function claimRepair(store, now) {
  return store.transaction(() => {
    for (const item of store.all("SELECT id FROM repairs WHERE status IN ('proposed', 'approved') AND expires_at <= ?", now))
      terminate(store, item.id, 'expired', now, 'approval_expired');
    const item = store.get(`SELECT r.* FROM repairs r JOIN events e ON e.id = r.event_id
      WHERE r.status = 'approved' AND NOT EXISTS (
        SELECT 1 FROM repairs other JOIN events target ON target.id = other.event_id
        WHERE target.host = e.host AND target.source = e.source AND target.check_name = e.check_name
          AND target.target = e.target AND other.status IN ('running', 'verifying', 'unknown'))
      ORDER BY r.id LIMIT 1`);
    if (!item) return null;
    let latest;
    try { latest = loadWatchConfig(store.config.config_path); } catch { /* A changed file invalidates the plan. */ }
    const invalid = validity(store, item, latest, now) ?? validity(store, item, store.config, now);
    if (invalid) {
      terminate(store, item.id, invalid.status, now, invalid.reason);
      return null;
    }
    if (Date.now() >= item.expires_at) {
      terminate(store, item.id, 'expired', Date.now(), 'approval_expired');
      return null;
    }
    store.run("UPDATE repairs SET status = 'running', started_at = ? WHERE id = ?", now, item.id);
    audit(store, item.id, 'running', now);
    return item;
  });
}

function queueVerification(store, id, execution, now, reason = null) {
  const scan = store.enqueue(now);
  store.run(`UPDATE repairs SET status = 'verifying', execution = ?, scan_id = ?, verification = NULL,
    finished_at = NULL, error = ? WHERE id = ?`, execution, scan, reason, id);
  audit(store, id, 'verifying', now, reason, scan);
}

export function verifyRepair(store, id, now) {
  return store.transaction(() => {
    const item = record(store, id);
    if (item.status !== 'unknown' && item.status !== 'verifying')
      throw Error('repair is not awaiting verification');
    if (item.status === 'unknown') {
      const plan = JSON.parse(item.plan);
      if (!sameValidation(store.config, store.eventRecord(item.event_id), plan)) throw Error('verification target changed');
      queueVerification(store, id, 'unknown', now, 'manual_verification');
    }
    return repairStatus(store, id);
  });
}

function sameValidation(config, event, plan) {
  try {
    const { validation_target, validation_rule, collector, network } = plan;
    return isDeepStrictEqual({ validation_target, validation_rule, collector, network }, validationPlan(config, event));
  } catch { return false; }
}

function reviewRepairs(store, now) {
  for (const item of store.all(`SELECT r.*, s.status AS scan_status, s.observations, s.finished_at AS observed_at
    FROM repairs r JOIN scans s ON s.id = r.scan_id
    WHERE r.status = 'verifying' AND s.finished_at IS NOT NULL`)) {
    store.transaction(() => {
      const plan = JSON.parse(item.plan);
      const target = store.eventRecord(item.event_id);
      let latest;
      try { latest = loadWatchConfig(store.config.config_path); } catch { /* Verification requires the same target. */ }
      const usable = latest && sameValidation(latest, target, plan) && sameValidation(store.config, target, plan);
      const evidence = usable && item.scan_status === 'succeeded'
        ? assess(JSON.parse(item.observations), [plan.validation_rule])[0] : null;
      const known = ['healthy', 'failure'].includes(evidence?.assessment);
      const status = evidence?.assessment === 'healthy' ? 'verified'
        : known || item.execution !== 'unknown' ? 'verification_failed' : 'unknown';
      const error = status === 'verified' ? null : !usable ? 'verification_target_changed'
        : known ? 'failure_still_observed' : 'verification_evidence_unavailable';
      store.run('UPDATE repairs SET verification = ? WHERE id = ?',
        JSON.stringify({ scan_id: item.scan_id, observed_at: item.observed_at, evidence }), item.id);
      terminate(store, item.id, status, now, error, item.scan_id);
    });
  }
}

export async function repairLoop(store, signal) {
  const runtime = '/run/user/' + process.getuid();
  const env = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
    XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + runtime + '/bus' };
  recoverRepairs(store, Date.now());
  while (!signal.aborted) {
    const now = Date.now();
    reviewRepairs(store, now);
    const item = claimRepair(store, now);
    if (!item) {
      try { await setTimeout(350, undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
      continue;
    }
    const { executable, args, timeout_seconds } = JSON.parse(item.plan);
    let failure;
    try { await exec(executable, args, { signal, timeout: timeout_seconds * 1000, killSignal: 'SIGKILL',
      env, cwd: store.config.state_dir, maxBuffer: 65536 }); }
    catch (error) { failure = error; }
    store.transaction(() => {
      const completedAt = Date.now();
      if (!failure) queueVerification(store, item.id, 'completed', completedAt);
      else if (!failure.pid && ['ENOENT', 'EACCES', 'ENOEXEC', 'EISDIR'].includes(failure.code)) {
        store.run("UPDATE repairs SET execution = 'failed' WHERE id = ?", item.id);
        terminate(store, item.id, 'execution_failed', completedAt, 'executable_unavailable');
      } else {
        store.run("UPDATE repairs SET execution = 'unknown' WHERE id = ?", item.id);
        const reason = signal.aborted ? 'execution_interrupted' : failure.killed ? 'execution_stopped' : 'execution_error';
        terminate(store, item.id, 'unknown', completedAt, reason);
      }
    });
  }
}
