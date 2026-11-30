-- Holds for incoming sync notes that carry no YAOS fileId.
-- Repository-only candidate: not applied to production D1.
-- yaos_sync_identity_review is keyed by file_id, so a note without a
-- fileId cannot be recorded there. This table keeps the arrival as
-- evidence instead of silently discarding it.

CREATE TABLE IF NOT EXISTS yaos_sync_unidentified_holds (
  path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  reason TEXT NOT NULL,
  first_received_at TEXT NOT NULL,
  last_received_at TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (path, content_hash, reason)
);

CREATE INDEX IF NOT EXISTS idx_yaos_sync_unidentified_holds_last_received
  ON yaos_sync_unidentified_holds(last_received_at);
