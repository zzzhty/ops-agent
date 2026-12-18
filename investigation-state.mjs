import { isLabel } from './ops-config.mjs';

const DAY = 86400000;

export const investigationSchema = `
  CREATE TABLE IF NOT EXISTS investigations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER NOT NULL REFERENCES events(id),
    request_id TEXT NOT NULL, trigger TEXT NOT NULL, question TEXT, status TEXT NOT NULL,
    created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, deadline_at INTEGER,
    wait_kind TEXT, wait_until INTEGER, wait_source TEXT, scan_id INTEGER, wake TEXT,
    packet TEXT, conversation_id NUMERIC, submission_id NUMERIC, cancel_at INTEGER,
    model_calls INTEGER NOT NULL DEFAULT 0, error TEXT, result TEXT,
    UNIQUE (event_id, request_id)
  );
  CREATE INDEX IF NOT EXISTS investigations_queue ON investigations(status, id);
  CREATE TABLE IF NOT EXISTS investigation_refreshes (
    task_id NUMERIC NOT NULL, investigation_id INTEGER NOT NULL REFERENCES investigations(id),
    since INTEGER NOT NULL, scan_id INTEGER, evidence TEXT,
    PRIMARY KEY (investigation_id, task_id)
  );
  CREATE TABLE IF NOT EXISTS investigation_tool_waits (
    investigation_id INTEGER NOT NULL REFERENCES investigations(id), kind TEXT NOT NULL,
    task_id NUMERIC NOT NULL, source TEXT, question TEXT NOT NULL,
    opened_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL, evidence TEXT,
    PRIMARY KEY (investigation_id, kind)
  );
  CREATE TABLE IF NOT EXISTS model_call_budget (day INTEGER PRIMARY KEY, calls INTEGER NOT NULL);
`;

export function enqueueInvestigation(store, eventId, requestId, input, now) {
  const config = store.config.investigation;
  if (!config) throw Error('investigations are disabled');
  const { trigger = 'manual', question = null, refresh = false, waitKind = refresh ? 'observation' : null,
    waitSeconds = 60, waitSource = null } = input;
  const event = store.eventRecord(eventId);
  if (waitKind === 'result' && !store.config.receiver?.sources.some(source => source.id === waitSource
      && source.kinds.includes('result') && source.hosts.includes(event.host)))
    throw Error('the result source is outside the event scope');
  if (waitKind === 'observation' && event.source !== 'local'
      && !store.config.receiver?.sources.some(source => source.id === event.source && source.hosts.includes(event.host)))
    throw Error('the event has no configured observation source');
  const existing = store.get('SELECT * FROM investigations WHERE event_id = ? AND request_id = ?', eventId, requestId);
  if (existing) {
    if (existing.trigger !== trigger || existing.question !== question || existing.wait_kind !== waitKind
        || existing.wait_source !== waitSource || (waitKind && existing.wait_until - existing.created_at !== waitSeconds * 1000)
        || Boolean(existing.scan_id) !== (refresh && event.source === 'local'))
      throw Error('investigation request ID already has different inputs');
    return investigationReply(existing);
  }
  const scan = refresh && event.source === 'local' ? store.enqueue(now) : null;
  const record = store.get(`INSERT INTO investigations
    (event_id, request_id, trigger, question, status, created_at, wait_kind, wait_until, wait_source, scan_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`, eventId, requestId, trigger, question,
  waitKind ? 'waiting' : 'queued', now, waitKind, waitKind ? now + waitSeconds * 1000 : null, waitSource, scan);
  return investigationReply(record);
}

function investigationReply(job) {
  return { investigation_id: job.id, event_id: job.event_id, status: job.status,
    wait_until: job.wait_until, scan_id: job.scan_id };
}

export function investigationStatus(store, id) {
  const job = store.get('SELECT * FROM investigations WHERE id = ?', id);
  if (!job) throw Error('investigation not found');
  return { ...job, packet: JSON.parse(job.packet), wake: JSON.parse(job.wake), result: JSON.parse(job.result),
    tool_waits: store.all('SELECT * FROM investigation_tool_waits WHERE investigation_id = ?', id)
      .map(row => ({ ...row, evidence: JSON.parse(row.evidence) })),
    refreshes: store.all('SELECT task_id, since, scan_id, evidence FROM investigation_refreshes WHERE investigation_id = ?', id)
      .map(row => ({ ...row, evidence: JSON.parse(row.evidence) })) };
}

export function wakeInvestigation(store, id, kind, evidence, now, source = null) {
  const value = JSON.stringify(evidence);
  const queued = store.run(`UPDATE investigations SET status = 'queued', wake = ?
    WHERE id = ? AND status = 'waiting' AND wait_kind = ? AND wait_source IS ?
      AND created_at <= ? AND wait_until > ?`, value, id, kind, source, evidence.observed_at, now).changes;
  if (queued || kind === 'observation') return Boolean(queued);
  return Boolean(store.run(`UPDATE investigation_tool_waits SET evidence = ?
    WHERE investigation_id = ? AND kind = ? AND source IS ? AND evidence IS NULL
      AND opened_at <= ? AND deadline_at > ? AND EXISTS (
        SELECT 1 FROM investigations WHERE id = ? AND status = 'running' AND cancel_at IS NULL)`,
  value, id, kind, source, evidence.observed_at, now, id).changes);
}

export function answerInvestigation(store, id, answer, now) {
  return store.transaction(() => {
    const job = store.get('SELECT * FROM investigations WHERE id = ?', id);
    if (!job) throw Error('investigation not found');
    if (job.wait_kind !== 'operator' && !store.get(`SELECT 1 FROM investigation_tool_waits
      WHERE investigation_id = ? AND kind = 'operator'`, id)) throw Error('investigation is not waiting for an operator');
    wakeInvestigation(store, id, 'operator', {
      id: 'operator:' + id, type: 'operator', observed_at: now, fact: true, data: { answer },
    }, now);
    return investigationReply(store.get('SELECT * FROM investigations WHERE id = ?', id));
  });
}

export function inputWaitForTool(store, job, task, { kind, source, question }, now) {
  return store.transaction(() => {
    const existing = store.get('SELECT * FROM investigation_tool_waits WHERE investigation_id = ? AND kind = ?', job.id, kind);
    if (existing?.task_id === task) return existing;
    if (existing || job.wait_kind === kind) return null;
    const event = store.eventRecord(job.event_id);
    if (kind === 'result' && !store.config.receiver?.sources.some(item => item.id === source
        && item.kinds.includes('result') && item.hosts.includes(event.host))) return null;
    return store.get(`INSERT INTO investigation_tool_waits (investigation_id, kind, task_id,
      source, question, opened_at, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    job.id, kind, task, source ?? null, question, now, job.deadline_at);
  });
}

export function cancelInvestigation(store, id, now) {
  return store.transaction(() => {
    const job = store.get('SELECT * FROM investigations WHERE id = ?', id);
    if (!job) throw Error('investigation not found');
    store.run(`UPDATE investigations SET status = 'cancelled', cancel_at = ?, finished_at = ?
      WHERE id = ? AND status IN ('queued', 'waiting')`, now, now, id);
    store.run(`UPDATE investigations SET cancel_at = coalesce(cancel_at, ?) WHERE id = ? AND status = 'running'`, now, id);
    return investigationReply(store.get('SELECT * FROM investigations WHERE id = ?', id));
  });
}

export function pollWaiting(store, now) {
  store.transaction(() => {
    store.run(`UPDATE investigations SET status = 'timed_out', finished_at = ?, error = 'signal_timeout'
      WHERE status = 'waiting' AND wait_until <= ?`, now, now);
    for (const job of store.all(`SELECT * FROM investigations WHERE status = 'waiting' AND wait_kind = 'observation'`)) {
      const event = store.eventRecord(job.event_id);
      const observation = store.newObservation(event, job.created_at, job.scan_id);
      if (observation) wakeInvestigation(store, job.id, 'observation', observation, now);
    }
  });
}

export function nextInvestigation(store, now) {
  return store.transaction(() => {
    const running = store.get("SELECT * FROM investigations WHERE status = 'running' ORDER BY id LIMIT 1");
    if (running) return running;
    const budget = store.config.investigation.timeout_seconds * 1000;
    return store.get(`UPDATE investigations SET status = 'running', started_at = ?, deadline_at = ?
      WHERE id = (SELECT id FROM investigations WHERE status = 'queued' ORDER BY id LIMIT 1)
      RETURNING *`, now, now + budget);
  });
}

export function finishInvestigation(store, id, outcome, now) {
  const { status, result = null, error = null } = outcome;
  store.run(`UPDATE investigations SET status = CASE WHEN cancel_at IS NOT NULL THEN 'cancelled' ELSE ? END,
    result = CASE WHEN cancel_at IS NULL THEN ? ELSE NULL END,
    error = CASE WHEN cancel_at IS NULL THEN ? ELSE NULL END, finished_at = ? WHERE id = ? AND status = 'running'`,
  status, result && JSON.stringify(result), error, now, id);
}

export function stopReason(store, id, now) {
  const job = store.get('SELECT status, cancel_at, deadline_at, error FROM investigations WHERE id = ?', id);
  if (!job || job.cancel_at || job.status !== 'running') return 'cancelled';
  if (now >= job.deadline_at) return 'model_timeout';
  return job.error;
}

export function reserveModelCall(store, id, now) {
  const config = store.config.investigation;
  return store.transaction(() => {
    const reason = stopReason(store, id, now);
    if (reason) return reason;
    const day = Math.floor(now / DAY);
    const allowed = store.get('SELECT model_calls FROM investigations WHERE id = ?', id).model_calls < config.model_calls_per_request
      && (store.get('SELECT calls FROM model_call_budget WHERE day = ?', day)?.calls ?? 0) < config.model_calls_per_day;
    if (!allowed) {
      store.run("UPDATE investigations SET error = 'model_budget_exhausted' WHERE id = ?", id);
      return 'model_budget_exhausted';
    }
    store.run('UPDATE investigations SET model_calls = model_calls + 1 WHERE id = ?', id);
    store.run(`INSERT INTO model_call_budget VALUES (?, 1)
      ON CONFLICT(day) DO UPDATE SET calls = calls + 1`, day);
    return null;
  });
}

export function packetFor(store, job) {
  if (job.packet) return JSON.parse(job.packet);
  const packet = store.evidencePacket(job.event_id);
  const wake = JSON.parse(job.wake);
  if (wake && !packet.some(item => item.id === wake.id)) packet.unshift(wake);
  store.run('UPDATE investigations SET packet = ? WHERE id = ?', JSON.stringify(packet), job.id);
  return packet;
}

export function refreshForTool(store, job, task, now) {
  return store.transaction(() => {
    const event = store.eventRecord(job.event_id);
    let refresh = store.get('SELECT * FROM investigation_refreshes WHERE investigation_id = ? AND task_id = ?', job.id, task);
    if (!refresh) {
      const scan = event.source === 'local' ? store.enqueue(now) : null;
      refresh = store.get('INSERT INTO investigation_refreshes VALUES (?, ?, ?, ?, NULL) RETURNING *',
        task, job.id, now, scan);
    }
    if (refresh.evidence !== null) return JSON.parse(refresh.evidence);
    const evidence = store.newObservation(event, refresh.since, refresh.scan_id);
    if (evidence) store.run('UPDATE investigation_refreshes SET evidence = ? WHERE investigation_id = ? AND task_id = ?',
      JSON.stringify(evidence), job.id, task);
    return evidence;
  });
}

export function requestInput(args) {
  const { refresh, wait, seconds, source, question } = args;
  if (refresh && wait && wait !== 'observation') throw Error('refresh requires observation wait');
  if (wait && !['observation', 'result', 'operator'].includes(wait)) throw Error('invalid investigation wait kind');
  if (seconds !== undefined && !wait && !refresh) throw Error('wait seconds require a wait');
  if (wait === 'result' ? !isLabel(source) : source !== undefined) throw Error('result wait needs a configured source');
  return { refresh, waitKind: wait ?? (refresh ? 'observation' : null),
    waitSeconds: seconds ?? 60, waitSource: source ?? null, question: question ?? null };
}
