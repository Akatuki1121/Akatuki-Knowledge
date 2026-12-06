-- Indexes that let GET /api/notes stream pages in list order.
-- Repository-only candidate: not applied to production D1.
-- The list orders the live notes + telegram_notes union by
-- (updated_at DESC, id ASC). With (deleted_at, updated_at DESC, id ASC)
-- on both tables, EXPLAIN QUERY PLAN against the captured schema shows
-- each UNION ALL branch reading through its index in exactly that order
-- (SEARCH ... USING INDEX, no USE TEMP B-TREE FOR ORDER BY), so a page
-- reads roughly LIMIT rows instead of scanning and sorting every live
-- row. A plain (updated_at DESC, id ASC) index does not achieve this:
-- the planner still filters through idx_notes_deleted_at and sorts.

CREATE INDEX IF NOT EXISTS idx_notes_list_order
  ON notes(deleted_at, updated_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS idx_telegram_notes_list_order
  ON telegram_notes(deleted_at, updated_at DESC, id ASC);
