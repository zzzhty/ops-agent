import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { severityRank } from './watch-config.mjs';
import { matchesScope } from './ops-config.mjs';

const scanSummary = 'id, kind, scheduled_at, status, requested_at, started_at, finished_at, attempts, error';
const deliverySummary = 'id, event_id, transition, status, attempts, created_at, next_attempt_at, updated_at, http_code, error';
const missingEvidence = ({ check_name: check, target }, reason) => ({
  check, target, assessment: 'unknown', observation: { status: 'missing_data', reason },
});

function openDatabase(path, readOnly = false) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.uid !== process.getuid()))
    throw Error('watch state files must be regular files owned by the current user');
  const db = new DatabaseSync(path, { readOnly });
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
  return db;
}

function checkDirectory(dir, create = false) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const directory = lstatSync(dir, { throwIfNoEntry: false });
  if (!directory) throw Error('watch state directory does not exist');
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077))
    throw Error('watch state directory must be private and owned by the current user');
}

// Keep the advisory lock outside the database that check and status access.
export function lockWatcher(dir) {
  checkDirectory(dir, true);
  const guard = openDatabase(join(dir, 'watch.lock'));
  try {
    guard.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
  } catch (error) {
    guard.close();
    if (error.errcode === 5) throw Error('a watcher is already running for this state directory');
    throw error;
  }
  return () => guard.close();
}

export class WatchStore {
  constructor(config, readOnly = false) {
    this.config = config;
    checkDirectory(config.state_dir, !readOnly);
    const path = join(config.state_dir, 'ops.sqlite');
    if (readOnly && !lstatSync(path, { throwIfNoEntry: false })) throw Error('watch state does not exist');
    this.db = openDatabase(path, readOnly);
    try {
      if (!readOnly) this.initialize();
      if (this.get('SELECT profile FROM settings WHERE id = 1')?.profile !== config.profile)
        throw Error('watch state belongs to another profile');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  initialize() {
    this.db.exec('PRAGMA synchronous = FULL');
    this.transaction(() => {
      this.db.exec('CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, profile TEXT NOT NULL)');
      this.run('INSERT OR IGNORE INTO settings VALUES (1, ?)', this.config.profile);
      if (this.get('SELECT profile FROM settings WHERE id = 1').profile !== this.config.profile)
        throw Error('watch state belongs to another profile');
      this.db.exec(`CREATE TABLE IF NOT EXISTS scans (
          id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, scheduled_at INTEGER UNIQUE,
          status TEXT NOT NULL, requested_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0, error TEXT, observations TEXT, assessments TEXT
        );
        CREATE INDEX IF NOT EXISTS scan_queue ON scans(status, id);
        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, check_name TEXT NOT NULL, target TEXT NOT NULL,
          state TEXT NOT NULL, severity TEXT NOT NULL, opened_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
          resolved_at INTEGER, assessment TEXT NOT NULL, evidence TEXT NOT NULL, scan_id INTEGER NOT NULL,
          host TEXT NOT NULL, source TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS timeline (
          id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          transition TEXT NOT NULL, observed_at INTEGER NOT NULL, scan_id INTEGER NOT NULL,
          severity TEXT NOT NULL, evidence TEXT NOT NULL, recorded_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS event_timeline ON timeline(event_id, id);
        CREATE TABLE IF NOT EXISTS deliveries (
          id TEXT PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          transition TEXT NOT NULL, url TEXT NOT NULL, idempotent INTEGER NOT NULL, payload TEXT NOT NULL,
          status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
          next_attempt_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, http_code INTEGER, error TEXT,
          acknowledged_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS event_delivery ON deliveries(event_id, created_at);
        CREATE INDEX IF NOT EXISTS delivery_queue ON deliveries(status, next_attempt_at);`);
      if (!this.hasColumn('events', 'host')) {
        this.db.exec("ALTER TABLE events ADD COLUMN host TEXT NOT NULL DEFAULT ''");
        this.db.exec("ALTER TABLE events ADD COLUMN source TEXT NOT NULL DEFAULT 'local'");
        this.run('UPDATE events SET host = ?', this.config.profile);
        this.db.exec('DROP INDEX IF EXISTS open_event');
      }
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS open_event ON events(host, source, check_name, target) WHERE state = 'open'");
      if (!this.hasColumn('deliveries', 'acknowledged_at'))
        this.db.exec('ALTER TABLE deliveries ADD COLUMN acknowledged_at INTEGER');
      if (!this.hasColumn('timeline', 'recorded_at')) {
        this.db.exec('ALTER TABLE timeline ADD COLUMN recorded_at INTEGER NOT NULL DEFAULT 0');
        this.db.exec('UPDATE timeline SET recorded_at = observed_at');
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS timeline_recorded ON timeline(recorded_at, id)');
    });
  }

  close() { this.db.close(); }
  run(sql, ...params) { return this.db.prepare(sql).run(...params); }
  get(sql, ...params) { return this.db.prepare(sql).get(...params); }
  all(sql, ...params) { return this.db.prepare(sql).all(...params); }
  hasColumn(table, column) {
    return Boolean(this.get('SELECT 1 FROM pragma_table_info(?) WHERE name = ?', table, column));
  }

  transaction(action, readOnly = false) {
    this.db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recover(now) {
    this.transaction(() => {
      this.run("UPDATE scans SET status = 'queued' WHERE status = 'running'");
      this.run(`UPDATE deliveries SET status = 'unknown', updated_at = ?, next_attempt_at = ?,
        http_code = NULL, error = 'interrupted' WHERE status = 'sending'`, now, now);
    });
  }

  enqueue(now, scheduledAt = null) {
    const { lastInsertRowid } = this.run(`INSERT INTO scans (kind, status, requested_at, scheduled_at)
      VALUES (?, 'queued', ?, ?) ON CONFLICT(scheduled_at) DO NOTHING`,
    scheduledAt === null ? 'manual' : 'scheduled', now, scheduledAt);
    return lastInsertRowid;
  }

  claimScan(now) {
    return this.get(`UPDATE scans SET status = 'running', started_at = ?, attempts = attempts + 1
      WHERE id = (SELECT id FROM scans WHERE status = 'queued' ORDER BY id LIMIT 1) RETURNING id`, now);
  }

  failScan(id, now, reason) {
    this.transaction(() => {
      const assessments = this.openChecks().map(row => missingEvidence(row, reason));
      this.run(`UPDATE scans SET status = 'failed', finished_at = ?, error = ?, assessments = ?
        WHERE id = ?`, now, reason, JSON.stringify(assessments), id);
      for (const evidence of assessments) this.recordEvidence(id, now, evidence);
    });
  }

  finishScan(id, now, observations, assessments) {
    this.transaction(() => {
      const assessed = new Set(assessments.map(({ check, target }) => check + '/' + target));
      const removed = this.openChecks().filter(({ check_name, target }) => !assessed.has(check_name + '/' + target));
      const evidence = [...assessments, ...removed.map(row => missingEvidence(row, 'rule_removed'))];
      this.run(`UPDATE scans SET status = 'succeeded', finished_at = ?, observations = ?, assessments = ?
        WHERE id = ?`, now, JSON.stringify(observations), JSON.stringify(evidence), id);
      for (const item of evidence) this.recordEvidence(id, now, item);
    });
  }

  openChecks() {
    return this.all("SELECT check_name, target FROM events WHERE state = 'open' AND host = ? AND source = 'local'",
      this.config.profile);
  }

  recordEvidence(scan, now, evidence, { host = this.config.profile, source = 'local', receivedAt = now } = {}) {
    const { check, target, assessment, severity, observation } = evidence;
    const previous = this.get(`SELECT * FROM events WHERE state = 'open'
      AND host = ? AND source = ? AND check_name = ? AND target = ?`, host, source, check, target);
    const serialized = JSON.stringify(evidence);
    if (previous && now < previous.last_seen_at) return previous.id;
    if (!previous) {
      if (assessment !== 'failure') return;
      const event = this.get(`INSERT INTO events (check_name, target, state, severity, opened_at,
        last_seen_at, assessment, evidence, scan_id, host, source)
        VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      check, target, severity, now, now, assessment, serialized, scan, host, source);
      this.recordTransition(event.id, 'opened', severity, scan, now, evidence, serialized, receivedAt);
      return event.id;
    }

    const resolved = assessment === 'healthy';
    const escalated = assessment === 'failure' && severityRank[severity] > severityRank[previous.severity];
    const currentSeverity = escalated ? severity : previous.severity;
    this.run(`UPDATE events SET state = ?, severity = ?, last_seen_at = ?, resolved_at = ?, assessment = ?,
      evidence = ?, scan_id = ? WHERE id = ?`,
    resolved ? 'resolved' : 'open', currentSeverity, now, resolved ? now : null, assessment, serialized, scan, previous.id);

    const priorEvidence = JSON.parse(previous.evidence);
    const prior = priorEvidence.observation;
    const changed = previous.assessment !== assessment || prior.status !== observation.status
      || prior.reason !== observation.reason || prior.active !== observation.active || prior.load !== observation.load
      || !isDeepStrictEqual(priorEvidence.matched, evidence.matched);
    const transition = resolved ? 'resolved' : escalated ? 'escalated' : changed ? 'evidence_changed' : null;
    if (transition) this.recordTransition(previous.id, transition, currentSeverity, scan, now, evidence, serialized, receivedAt);
    if (assessment === 'failure' && !escalated) this.maybeRemind(previous, currentSeverity, now, evidence, receivedAt);
    return previous.id;
  }

  recordTransition(eventId, transition, severity, scan, now, evidence, serialized, receivedAt) {
    const { lastInsertRowid } = this.run(`INSERT INTO timeline (event_id, transition, observed_at, scan_id, severity, evidence, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, eventId, transition, now, scan, severity, serialized, receivedAt);
    this.enqueueDelivery(eventId, transition, severity, now, evidence, receivedAt);
    return lastInsertRowid;
  }

  maybeRemind(event, severity, now, evidence, receivedAt) {
    const { reminder_seconds } = this.config.notifications;
    if (!reminder_seconds || now - event.opened_at < reminder_seconds * 1000) return;
    const latest = this.get('SELECT created_at, acknowledged_at FROM deliveries WHERE event_id = ? ORDER BY rowid DESC LIMIT 1', event.id);
    if (!latest?.acknowledged_at && receivedAt - (latest?.created_at ?? event.opened_at) >= reminder_seconds * 1000)
      this.enqueueDelivery(event.id, 'reminder', severity, now, evidence, receivedAt);
  }

  maintenance(event, at) {
    return (this.config.maintenance ?? []).find(window => at >= window.starts_at && at < window.ends_at
      && matchesScope(window.scope, event));
  }

  enqueueDelivery(eventId, transition, severity, now, { check, target }, at) {
    const notification = this.config.notifications;
    if (notification.mode !== 'alert' || !notification.on.includes(transition)) return;
    const event = this.get('SELECT host, source, check_name, target FROM events WHERE id = ?', eventId);
    const id = randomUUID();
    const payload = { delivery_id: id, event_id: eventId, profile: event.host, transition, severity,
      check, target, observed_at: now };
    if (event.source !== 'local') payload.source = event.source;
    const suppressed = this.maintenance(event, at);
    this.run(`INSERT INTO deliveries (id, event_id, transition, url, idempotent, payload, status,
      created_at, next_attempt_at, updated_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, eventId, transition, notification.url, Number(notification.idempotent), JSON.stringify(payload),
    suppressed ? 'suppressed' : 'pending', at, at, at, suppressed ? 'maintenance' : null);
  }

  claimDelivery(now) {
    const { url, max_attempts, idempotent } = this.config.notifications;
    return this.transaction(() => {
      const entry = this.get(`SELECT d.id, e.host, e.check_name, e.target
        FROM deliveries d JOIN events e ON e.id = d.event_id WHERE url = ? AND attempts < ? AND next_attempt_at <= ?
        AND (status = 'pending' OR (status = 'unknown' AND idempotent = 1 AND ? = 1))
        ORDER BY next_attempt_at, d.rowid LIMIT 1`, url, max_attempts, now, Number(idempotent));
      if (!entry) return;
      const window = this.maintenance(entry, now);
      if (window) {
        this.run(`UPDATE deliveries SET status = 'suppressed', updated_at = ?, error = 'maintenance'
          WHERE id = ? AND status = 'pending'`, now, entry.id);
        this.run(`UPDATE deliveries SET next_attempt_at = ? WHERE id = ? AND status = 'unknown'`,
          window.ends_at, entry.id);
        return;
      }
      return this.get(`UPDATE deliveries SET status = 'sending', attempts = attempts + 1, updated_at = ?
        WHERE id = ? RETURNING id, payload, attempts`, now, entry.id);
    });
  }

  finishDelivery(id, now, { status, httpCode = null, error = null }) {
    this.run(`UPDATE deliveries SET status = ?, updated_at = ?, next_attempt_at = ?, http_code = ?, error = ?
      WHERE id = ?`, status, now, now + this.config.notifications.retry_seconds * 1000, httpCode, error, id);
  }

  prune(now) {
    const cutoff = now - this.config.retention_days * 86400000;
    this.transaction(() => {
      this.run('DELETE FROM scans WHERE finished_at < ? ' + this.retainedScans(), cutoff);
      this.run(`DELETE FROM events WHERE resolved_at < ? AND NOT EXISTS (
        SELECT 1 FROM deliveries WHERE event_id = events.id AND status IN ('pending', 'sending', 'unknown'))
        ` + this.retainedEvents(), cutoff);
    });
  }

  retainedEvents() { return ''; }
  retainedScans() { return ''; }

  scan(id) {
    const record = this.get('SELECT * FROM scans WHERE id = ?', id);
    if (!record) throw Error('scan not found');
    return { ...record, observations: JSON.parse(record.observations), assessments: JSON.parse(record.assessments) };
  }

  event(id) {
    return this.transaction(() => {
      const record = this.get('SELECT * FROM events WHERE id = ?', id);
      if (!record) throw Error('event not found');
      return { ...record, evidence: JSON.parse(record.evidence),
        timeline: this.all('SELECT * FROM timeline WHERE event_id = ? ORDER BY id', id)
          .map(entry => ({ ...entry, evidence: JSON.parse(entry.evidence) })),
        deliveries: this.all('SELECT ' + deliverySummary
          + (this.hasColumn('deliveries', 'acknowledged_at') ? ', acknowledged_at' : '')
          + ' FROM deliveries WHERE event_id = ? ORDER BY rowid', id) };
    }, true);
  }

  status() {
    return this.transaction(() => {
      const counts = table => Object.fromEntries(
        this.all('SELECT status, count(*) AS count FROM ' + table + ' GROUP BY status').map(row => [row.status, row.count]));
      const latest = status => this.get('SELECT ' + scanSummary +
        ' FROM scans WHERE status = ? ORDER BY finished_at DESC, id DESC LIMIT 1', status) ?? null;
      return { profile: this.config.profile, last_success: latest('succeeded'), last_failure: latest('failed'),
        scans: counts('scans'), deliveries: counts('deliveries'),
        recent_scans: this.all('SELECT ' + scanSummary + ' FROM scans ORDER BY id DESC LIMIT 20'),
        events: this.all(`SELECT id, check_name, target, state, severity, opened_at, last_seen_at, resolved_at,
          assessment, scan_id` + (this.hasColumn('events', 'host') ? ', host, source' : '') +
          " FROM events ORDER BY (state = 'open') DESC, last_seen_at DESC, id DESC LIMIT 50") };
    }, true);
  }
}
