// A single durable cursor covers incident changes and investigation milestones.
// The triggers append in the same transaction as the source mutation. Only
// typed metadata is copied; evidence and operator text stay in their owners.
export const eventTimelineSchema = `
  CREATE TABLE IF NOT EXISTS event_progress (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    recorded_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    investigation_id INTEGER,
    reference_id INTEGER,
    wait_kind TEXT
  );
  CREATE INDEX IF NOT EXISTS event_progress_cursor ON event_progress(event_id, id);

  CREATE TRIGGER IF NOT EXISTS event_progress_transition AFTER INSERT ON timeline
  BEGIN
    INSERT INTO event_progress (event_id, kind, state, reference_id)
      VALUES (NEW.event_id, 'event', NEW.transition, NEW.id);
  END;

  CREATE TRIGGER IF NOT EXISTS event_progress_investigation_started AFTER INSERT ON investigations
  BEGIN
    INSERT INTO event_progress (event_id, kind, state, investigation_id, wait_kind)
      VALUES (NEW.event_id, 'investigation', NEW.status, NEW.id, NEW.wait_kind);
  END;

  CREATE TRIGGER IF NOT EXISTS event_progress_investigation_status AFTER UPDATE OF status, cancel_at ON investigations
  WHEN OLD.status <> NEW.status OR (OLD.cancel_at IS NULL AND NEW.cancel_at IS NOT NULL)
  BEGIN
    INSERT INTO event_progress (event_id, kind, state, investigation_id, wait_kind)
      VALUES (NEW.event_id, 'investigation',
        CASE WHEN OLD.status = NEW.status THEN 'cancel_requested' ELSE NEW.status END,
        NEW.id, CASE WHEN NEW.status = 'waiting' THEN NEW.wait_kind END);
  END;

  CREATE TRIGGER IF NOT EXISTS event_progress_tool_wait AFTER INSERT ON investigation_tool_waits
  BEGIN
    INSERT INTO event_progress (event_id, kind, state, investigation_id, wait_kind)
      SELECT event_id, 'input', 'waiting', id, NEW.kind FROM investigations WHERE id = NEW.investigation_id;
  END;

  CREATE TRIGGER IF NOT EXISTS event_progress_tool_input AFTER UPDATE OF evidence ON investigation_tool_waits
  WHEN OLD.evidence IS NULL AND NEW.evidence IS NOT NULL
  BEGIN
    INSERT INTO event_progress (event_id, kind, state, investigation_id, wait_kind)
      SELECT event_id, 'input', 'received', id, NEW.kind FROM investigations WHERE id = NEW.investigation_id;
  END;

  CREATE TRIGGER IF NOT EXISTS event_progress_refresh AFTER UPDATE OF evidence ON investigation_refreshes
  WHEN OLD.evidence IS NULL AND NEW.evidence IS NOT NULL
  BEGIN
    INSERT INTO event_progress (event_id, kind, state, investigation_id, reference_id)
      SELECT event_id, 'observation', 'collected', id, NEW.scan_id FROM investigations WHERE id = NEW.investigation_id;
  END;
`;

export function eventTimeline(store, eventId, after, limit) {
  return store.transaction(() => {
    const event = store.get('SELECT id, host, source, check_name, target, state, assessment FROM events WHERE id = ?', eventId);
    if (!event) throw Error('event not found');
    if (!store.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_progress'"))
      throw Error('event timeline is not initialized; start the updated watcher');
    const entries = store.all(`SELECT id AS cursor, recorded_at, kind, state, investigation_id, reference_id, wait_kind
      FROM event_progress WHERE event_id = ? AND id > ? ORDER BY id LIMIT ?`, eventId, after, limit + 1);
    const hasMore = entries.length > limit;
    if (hasMore) entries.pop();
    return { event, entries, next_cursor: entries.at(-1)?.cursor ?? after, has_more: hasMore };
  }, true);
}
