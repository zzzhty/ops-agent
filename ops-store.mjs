import { WatchStore } from './watch-store.mjs';
import { matchesScope, readRunbook } from './ops-config.mjs';
import { enqueueInvestigation, investigationSchema, wakeInvestigation } from './investigation-state.mjs';
import { actionSchema } from './repairs.mjs';
import { eventTimelineSchema } from './event-timeline.mjs';

const DAY = 86400000;
const eventFields = 'id, host, source, check_name, target, state, severity, opened_at, last_seen_at, resolved_at, assessment';
const evidenceFact = evidence => ['healthy', 'failure'].includes(evidence.assessment);

function observationRef(event, evidence) {
  const source = evidence.signal;
  const id = source ? 'signal:' + source.source + ':' + source.id
    : event.scan_id ? 'scan:' + event.scan_id + ':' + event.check_name + ':' + event.target
      : 'event:' + event.id + ':' + event.last_seen_at;
  return { id, type: 'observation', observed_at: event.last_seen_at, fact: evidenceFact(evidence), data: evidence };
}

export class OpsStore extends WatchStore {
  initialize() {
    super.initialize();
    this.transaction(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS signals (
        source TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, host TEXT NOT NULL,
        observed_at INTEGER NOT NULL, received_at INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (source, id)
      );
      CREATE INDEX IF NOT EXISTS signals_host_kind ON signals(host, kind, observed_at);
      CREATE TABLE IF NOT EXISTS signal_heads (
        host TEXT NOT NULL, source TEXT NOT NULL, check_name TEXT NOT NULL, target TEXT NOT NULL,
        observed_at INTEGER NOT NULL, PRIMARY KEY (host, source, check_name, target)
      );
      CREATE TABLE IF NOT EXISTS heartbeat_hosts (
        host TEXT NOT NULL, source TEXT NOT NULL, expected_since INTEGER NOT NULL,
        last_seen_at INTEGER, last_received_at INTEGER, PRIMARY KEY (host, source)
      );
      CREATE TABLE IF NOT EXISTS report_hosts (
        host TEXT NOT NULL, source TEXT NOT NULL, expected_since INTEGER NOT NULL,
        last_seen_at INTEGER, last_received_at INTEGER, PRIMARY KEY (host, source)
      );
      CREATE TABLE IF NOT EXISTS digests (
        period_end INTEGER PRIMARY KEY, period_start INTEGER NOT NULL, report TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_status (
        name TEXT PRIMARY KEY, status TEXT NOT NULL, at INTEGER NOT NULL
      );
    ` + investigationSchema + actionSchema + eventTimelineSchema));
  }

  hasOpsState() { return Boolean(this.get("SELECT 1 FROM sqlite_master WHERE name = 'signals' AND type = 'table'")); }

  retainedEvents() {
    return `AND NOT EXISTS (SELECT 1 FROM investigations WHERE event_id = events.id)
      AND NOT EXISTS (SELECT 1 FROM repairs WHERE event_id = events.id)`;
  }

  retainedScans() {
    return `AND NOT EXISTS (SELECT 1 FROM repairs WHERE scan_id = scans.id AND status = 'verifying')
      AND NOT EXISTS (SELECT 1 FROM investigations WHERE scan_id = scans.id AND status = 'waiting')
      AND NOT EXISTS (SELECT 1 FROM investigation_refreshes r JOIN investigations i ON i.id = r.investigation_id
        WHERE r.scan_id = scans.id AND i.status = 'running')`;
  }

  prune(now) {
    super.prune(now);
    const cutoff = now - this.config.retention_days * DAY;
    this.transaction(() => {
      this.run('DELETE FROM signals WHERE received_at < ? AND observed_at < ?', cutoff, cutoff);
      this.run('DELETE FROM digests WHERE period_end < ?', cutoff);
      this.run('DELETE FROM model_call_budget WHERE day < ?', Math.floor(cutoff / DAY));
    });
  }

  recordTransition(eventId, transition, severity, scan, now, evidence, serialized, receivedAt) {
    const id = super.recordTransition(eventId, transition, severity, scan, now, evidence, serialized, receivedAt);
    const config = this.config.investigation;
    if (!config?.auto.includes(transition)) return id;
    if (transition === 'evidence_changed' && !evidenceFact(evidence)) return id;
    const last = this.get("SELECT max(created_at) AS at FROM investigations WHERE event_id = ? AND trigger <> 'manual'", eventId);
    if (last.at !== null && receivedAt - last.at < config.cooldown_seconds * 1000) return id;
    enqueueInvestigation(this, eventId, 'transition-' + id, { trigger: transition }, receivedAt);
    return id;
  }

  worker(name, status, now = Date.now()) {
    this.run(`INSERT INTO worker_status (name, status, at) VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET status = excluded.status, at = excluded.at`, name, status, now);
  }

  acceptSignal(source, packet, now) {
    const { id, host, kind, observed_at: at } = packet;
    return this.transaction(() => {
      const payload = JSON.stringify(packet);
      const prior = this.get('SELECT payload FROM signals WHERE source = ? AND id = ?', source.id, id);
      if (prior) return prior.payload === payload ? 'duplicate' : 'conflict';
      if (now - at > this.config.retention_days * DAY || at > now + 30000) return 'outside_window';
      // Seed from retained pre-upgrade reports before inserting the new signal.
      if (kind === 'report' && source.report_timeout_seconds) this.ensureReportHost(host, source.id, now);
      this.run('INSERT INTO signals VALUES (?, ?, ?, ?, ?, ?, ?)', source.id, id, kind, host, at, now, payload);
      if (kind === 'heartbeat') this.heartbeat(source, packet, now);
      if (kind === 'report' && source.report_timeout_seconds) this.reportReceived(source, packet, now);
      if (kind === 'alert' || kind === 'report') {
        const findings = kind === 'report' ? packet.findings : [packet];
        for (const finding of findings) {
          const { check, target, assessment, severity, observation } = finding;
          const advanced = this.run(`INSERT INTO signal_heads VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(host, source, check_name, target) DO UPDATE SET observed_at = excluded.observed_at
            WHERE excluded.observed_at > signal_heads.observed_at`, host, source.id, check, target, at).changes;
          if (!advanced) continue;
          const evidence = { check, target, assessment, ...(severity ? { severity } : {}), observation,
            signal: { source: source.id, id, kind, received_at: now } };
          this.recordEvidence(0, at, evidence, { host, source: source.id, receivedAt: now });
        }
      }
      if (kind === 'result') {
        const job = this.get(`SELECT i.id FROM investigations i JOIN events e ON e.id = i.event_id
          WHERE i.id = ? AND e.host = ?`, packet.investigation_id, host);
        if (job) wakeInvestigation(this, job.id, 'result', {
          id: 'signal:' + source.id + ':' + id, type: 'result', observed_at: at, fact: packet.outcome !== 'unknown',
          data: { host, source: source.id, outcome: packet.outcome, reference: packet.reference },
        }, now, source.id);
      }
      return 'accepted';
    });
  }

  heartbeat(source, { id, host, observed_at: at }, now) {
    if (source.heartbeat_timeout_seconds && now - at >= source.heartbeat_timeout_seconds * 1000) return;
    const advanced = this.run(`INSERT INTO heartbeat_hosts VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(host, source) DO UPDATE SET last_seen_at = excluded.last_seen_at, last_received_at = excluded.last_received_at
      WHERE heartbeat_hosts.last_seen_at IS NULL OR excluded.last_seen_at > heartbeat_hosts.last_seen_at`,
    host, source.id, now, at, now).changes;
    if (advanced) this.recordEvidence(0, now, { check: 'host', target: 'heartbeat', assessment: 'healthy',
      observation: { status: 'ok', reason: 'heartbeat_received', heartbeat_at: at },
      signal: { source: source.id, id, kind: 'heartbeat', received_at: now },
    }, { host, source: source.id });
  }

  checkHeartbeats(now) {
    const sources = this.config.receiver?.sources.filter(source => source.heartbeat_timeout_seconds) ?? [];
    if (!sources.length) return;
    this.transaction(() => {
      for (const { id, hosts, heartbeat_timeout_seconds: seconds } of sources) {
        for (const host of hosts) {
          this.run(`INSERT OR IGNORE INTO heartbeat_hosts (host, source, expected_since) VALUES (?, ?, ?)`, host, id, now);
          const row = this.get('SELECT * FROM heartbeat_hosts WHERE host = ? AND source = ?', host, id);
          const last = row.last_seen_at === null ? row.expected_since : Math.min(row.last_seen_at, row.last_received_at);
          if (now - last < seconds * 1000) continue;
          const evidence = { check: 'host', target: 'heartbeat', assessment: 'failure', severity: 'warning',
            observation: { status: 'missing_data', reason: 'heartbeat_overdue', heartbeat_at: row.last_seen_at },
          };
          const open = this.get(`SELECT * FROM events WHERE state = 'open' AND host = ? AND source = ?
            AND check_name = 'host' AND target = 'heartbeat'`, host, id);
          if (open) this.maybeRemind(open, open.severity, now, evidence, now);
          else this.recordEvidence(0, now, evidence, { host, source: id });
        }
      }
    });
  }

  ensureReportHost(host, source, now) {
    const row = this.get('SELECT * FROM report_hosts WHERE host = ? AND source = ?', host, source);
    if (row) return row;
    const previous = this.get(`SELECT observed_at, received_at FROM signals
      WHERE host = ? AND source = ? AND kind = 'report'
      ORDER BY observed_at DESC, received_at ASC, id LIMIT 1`, host, source);
    this.run('INSERT INTO report_hosts VALUES (?, ?, ?, ?, ?)', host, source, now,
      previous?.observed_at ?? null, previous?.received_at ?? null);
    return this.get('SELECT * FROM report_hosts WHERE host = ? AND source = ?', host, source);
  }

  reportReceived(source, { id, host, observed_at: at }, now) {
    const advanced = this.run(`UPDATE report_hosts SET last_seen_at = ?, last_received_at = ?
      WHERE host = ? AND source = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
    at, now, host, source.id, at).changes;
    if (!advanced || now - at >= source.report_timeout_seconds * 1000) return;
    // Recovery is a receiver-side observation of freshness, not a service finding.
    this.recordEvidence(0, now, { check: 'host', target: 'report', assessment: 'healthy',
      observation: { status: 'ok', reason: 'report_received', report_at: at },
      signal: { source: source.id, id, kind: 'report', received_at: now },
    }, { host, source: source.id });
  }

  checkReports(now) {
    const sources = this.config.receiver?.sources.filter(source => source.report_timeout_seconds) ?? [];
    if (!sources.length) return;
    this.transaction(() => {
      for (const { id, hosts, report_timeout_seconds: seconds } of sources) {
        for (const host of hosts) {
          const row = this.ensureReportHost(host, id, now);
          const last = row.last_seen_at === null ? row.expected_since : Math.min(row.last_seen_at, row.last_received_at);
          if (now - last < seconds * 1000) continue;
          const evidence = { check: 'host', target: 'report', assessment: 'failure', severity: 'warning',
            observation: { status: 'missing_data', reason: row.last_seen_at === null ? 'report_missing' : 'report_overdue',
              report_at: row.last_seen_at },
          };
          const open = this.get(`SELECT * FROM events WHERE state = 'open' AND host = ? AND source = ?
            AND check_name = 'host' AND target = 'report'`, host, id);
          if (!open || JSON.parse(open.evidence).observation.report_at !== row.last_seen_at)
            this.recordEvidence(0, now, evidence, { host, source: id });
          else this.maybeRemind(open, open.severity, now, evidence, now);
        }
      }
    });
  }

  acknowledge(id, now) {
    const delivery = this.get(`UPDATE deliveries SET acknowledged_at = coalesce(acknowledged_at, ?)
      WHERE id = ? RETURNING id, event_id, status, acknowledged_at`, now, id);
    if (!delivery) throw Error('delivery not found');
    return delivery;
  }

  makeDigest(now) {
    const period = this.config.digest_seconds * 1000;
    if (!period) return;
    const end = Math.floor(now / period) * period;
    if (this.get('SELECT 1 FROM digests WHERE period_end = ?', end)) return;
    this.transaction(() => {
      if (this.get('SELECT 1 FROM digests WHERE period_end = ?', end)) return;
      const last = this.get('SELECT max(period_end) AS at FROM digests').at;
      const start = Math.max(last ?? end - period, end - this.config.retention_days * DAY);
      if (start >= end) return;
      const changes = this.all(`SELECT t.id, t.event_id, t.transition, t.severity, t.observed_at, t.recorded_at,
        e.host, e.source, e.check_name, e.target FROM timeline t JOIN events e ON e.id = t.event_id
        WHERE t.recorded_at >= ? AND t.recorded_at < ?
        ORDER BY t.recorded_at DESC, t.id DESC LIMIT 101`, start, end);
      const notifications = this.all(`SELECT status, count(*) AS count FROM deliveries
        WHERE created_at >= ? AND created_at < ? GROUP BY status`, start, end);
      const open = this.all("SELECT severity, count(*) AS count FROM events WHERE state = 'open' GROUP BY severity");
      this.run('INSERT INTO digests VALUES (?, ?, ?)', end, start,
        JSON.stringify({ changes: changes.slice(0, 100), truncated: changes.length > 100, notifications, open }));
    });
  }

  digest() {
    const row = this.get('SELECT * FROM digests ORDER BY period_end DESC LIMIT 1');
    return row ? { ...row, report: JSON.parse(row.report) } : null;
  }

  status() {
    const result = super.status();
    if (!this.hasOpsState()) return result;
    const countByStatus = table => this.all('SELECT status, count(*) AS count FROM ' + table + ' GROUP BY status');
    return { ...result, hosts: this.all('SELECT * FROM heartbeat_hosts ORDER BY host, source'),
      reports: this.get("SELECT 1 FROM sqlite_master WHERE name = 'report_hosts' AND type = 'table'")
        ? this.all('SELECT * FROM report_hosts ORDER BY host, source') : [],
      investigations: countByStatus('investigations'), repairs: countByStatus('repairs'),
      workers: this.all('SELECT * FROM worker_status ORDER BY name'), digest: this.digest()?.period_end ?? null };
  }

  event(id) {
    const record = super.event(id);
    if (!this.hasOpsState()) return record;
    return { ...record, investigations: this.all(`SELECT id, request_id, trigger, status, created_at,
      started_at, finished_at, error FROM investigations WHERE event_id = ? ORDER BY id DESC LIMIT 50`, id),
    repairs: this.all('SELECT id, action_id, status, created_at FROM repairs WHERE event_id = ? ORDER BY id DESC LIMIT 50', id) };
  }

  eventRecord(id) {
    const event = this.get('SELECT * FROM events WHERE id = ?', id);
    if (!event) throw Error('event not found');
    return event;
  }

  // Fetch by origin even after resolution. A later incident with the same target stays separate.
  newObservation(event, since, scanId = null) {
    if (event.source === 'local') {
      const scan = scanId === null
        ? this.get(`SELECT id, finished_at, assessments FROM scans WHERE finished_at > ? AND status IN ('succeeded', 'failed')
          ORDER BY id DESC LIMIT 1`, since)
        : this.get('SELECT id, finished_at, assessments FROM scans WHERE id = ? AND finished_at IS NOT NULL', scanId);
      const item = JSON.parse(scan?.assessments ?? '[]').find(({ check, target }) => check === event.check_name && target === event.target);
      if (item) return observationRef({ ...event, scan_id: scan.id, last_seen_at: scan.finished_at }, item);
    } else {
      const current = this.eventRecord(event.id);
      if (current.last_seen_at > since && (current.check_name !== 'host' || current.assessment === 'healthy'))
        return observationRef(current, JSON.parse(current.evidence));
    }
    return null;
  }

  correlation(event) {
    const topology = this.config.topology;
    const roots = topology.filter(item => matchesScope(item.scope, event)).map(item => item.id);
    const walk = (ids, adjacent) => {
      const seen = new Set(ids);
      for (const id of seen) for (const next of adjacent(id)) seen.add(next);
      return seen;
    };
    const upstream = walk(roots, id => topology.find(item => item.id === id).depends_on);
    const downstream = walk(roots, id => topology.filter(item => item.depends_on.includes(id)).map(item => item.id));
    const links = topology.filter(item => upstream.has(item.id) || downstream.has(item.id))
      .map(item => ({ id: 'topology:' + item.id, type: 'topology', data: { service: item.id,
        role: roots.includes(item.id) ? 'observed' : downstream.has(item.id) ? 'dependent' : 'dependency',
        depends_on: item.depends_on.filter(id => upstream.has(id) || downstream.has(id)) } }));
    const serviceIds = new Set(links.map(entry => entry.data.service));
    const filters = topology.filter(item => serviceIds.has(item.id) && item.scope.host);
    const changes = filters.length ? this.all(`SELECT * FROM signals WHERE kind = 'change' AND (`
      + filters.map(() => "(host = ? AND json_extract(payload, '$.service') = ?)").join(' OR ')
      + ') AND observed_at <= ? AND observed_at >= ? ORDER BY observed_at DESC LIMIT 12',
    ...filters.flatMap(item => [item.scope.host, item.id]), event.last_seen_at, event.opened_at - DAY)
      .map(row => ({ ...row, payload: JSON.parse(row.payload) }))
      .map(row => ({ id: 'change:' + row.source + ':' + row.id, type: 'change',
        observed_at: row.observed_at, data: { host: row.host, service: row.payload.service,
          change: row.payload.change, reference: row.payload.reference } })) : [];
    const history = this.all(`SELECT ` + eventFields + `, evidence FROM events WHERE host = ? AND source = ? AND check_name = ?
      AND target = ? AND state = 'resolved' AND id <> ? AND opened_at <= ? ORDER BY resolved_at DESC LIMIT 5`,
    event.host, event.source, event.check_name, event.target, event.id, event.opened_at).map(row => {
      const { evidence, ...data } = row;
      const repairs = this.all(`SELECT id, action_id, status, scan_id, finished_at FROM repairs
        WHERE event_id = ? ORDER BY id DESC LIMIT 3`, row.id);
      return { id: 'history:' + row.id, type: 'history', observed_at: row.resolved_at,
        data: { ...data, evidence: JSON.parse(evidence), repairs } };
    });
    return { links, changes, history };
  }

  evidencePacket(eventId) {
    return this.transaction(() => {
      const event = this.eventRecord(eventId);
      const { links, changes, history } = this.correlation(event);
      const timeline = this.all(`SELECT id, transition, observed_at, evidence FROM timeline
        WHERE event_id = ? ORDER BY id DESC LIMIT 10`, eventId).reverse().map(row => {
        const evidence = JSON.parse(row.evidence);
        return { id: 'timeline:' + eventId + ':' + row.id, type: 'transition', observed_at: row.observed_at,
          fact: evidenceFact(evidence), data: { transition: row.transition, evidence } };
      });
      const books = [];
      // The configured selector is resolved by the host. Tools receive text, never a file path.
      for (const book of this.config.runbooks.filter(item => matchesScope(item.scope, event)).slice(0, 4)) {
        try { books.push({ id: 'runbook:' + book.id, type: 'runbook', data: readRunbook(book.file) }); }
        catch { books.push({ id: 'runbook:' + book.id, type: 'unavailable', data: 'runbook_unavailable' }); }
      }
      return [observationRef(event, JSON.parse(event.evidence)), ...timeline, ...books, ...history, ...links, ...changes];
    }, true);
  }

  report(eventId = null) {
    if (eventId !== null) {
      const event = this.eventRecord(eventId);
      const { evidence, ...record } = event;
      return { event: record, observation: observationRef(event, JSON.parse(evidence)), ...this.correlation(event) };
    }
    return this.all(`SELECT host, source, check_name, target, count(*) AS occurrences,
      min(opened_at) AS first_seen_at, max(resolved_at) AS last_resolved_at
      FROM events WHERE state = 'resolved' GROUP BY host, source, check_name, target HAVING count(*) > 1
      ORDER BY occurrences DESC, last_resolved_at DESC LIMIT 50`).map(item => ({
      ...item, events: this.all(`SELECT id, opened_at, resolved_at FROM events WHERE host = ? AND source = ?
        AND check_name = ? AND target = ? AND state = 'resolved' ORDER BY resolved_at DESC LIMIT 5`,
      item.host, item.source, item.check_name, item.target),
    }));
  }
}
