#!/usr/bin/env python3
"""Behavioural test for GET /api/notes/count (countNotes).

The count endpoint answers "how many" for the same live universe as
GET /api/notes (archived notes excluded, Telegram notes included unless
a prefix is given) without returning rows, so callers that only need a
number stop paying for the list's page query. It adds two filters the
list does not have: `tag` (an exact element match against tags_json)
and `updatedAfter` / `updatedBefore` (an inclusive updated_at range).

This test extracts the count SQL template from src/index.js, runs it
against production-shaped fixtures in sqlite, and checks every filter
plus agreement with the list's own totalCount query on the same
fixtures. The fixtures include a note whose tag merely contains the
queried tag as a substring, a malformed tags_json row that must count
without erroring and never match a tag, and deleted rows that must
never count. Static checks pin the route registration: the exact
`/api/notes/count` route must appear before the generic
`/api/notes/<path>` GET handler so "count" is never read as a path.
"""
import re
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "src" / "index.js"
SCHEMA = ROOT / "schema-snapshots" / "live-d1-schema-2026-10-19.sql"


def fail(message):
    print(f"FAIL: {message}")
    raise SystemExit(1)


def extract_sql(anchor, occurrence=0):
    source = SOURCE.read_text(encoding="utf-8")
    at = source.find(anchor)
    if at < 0:
        fail(f"{anchor} not found in src/index.js")
    templates = re.findall(r"env\.DB\.prepare\(`([\s\S]*?)`\)", source[at:])
    if len(templates) <= occurrence:
        fail(f"SQL template {occurrence} not found after {anchor}")
    sql = templates[occurrence].replace("\\\\", "\\")
    if "${" in sql:
        fail("unexpanded placeholder left in extracted SQL")
    return source, sql


def insert_row(db, table, values):
    info = db.execute(f"PRAGMA table_info({table})").fetchall()
    columns = [row[1] for row in info]
    row = {}
    for _, name, declared, _, _, pk in info:
        if name in values:
            row[name] = values[name]
        elif pk and "INT" in (declared or "").upper():
            row[name] = None
        elif "INT" in (declared or "").upper():
            row[name] = 0
        elif any(kind in (declared or "").upper() for kind in ("REAL", "FLOA", "DOUB")):
            row[name] = 0.0
        else:
            row[name] = ""
    db.execute(
        f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join('?' for _ in columns)})",
        [row[column] for column in columns],
    )


# (path, tags_json, updated_at, deleted_at)
NOTE_FIXTURES = [
    ("Notes/a1.md", '["日常"]', "2026-11-10T00:00:00Z", None),
    ("Notes/a2.md", '["日常", "買い物"]', "2026-11-12T00:00:00Z", None),
    ("Notes/a3.md", '["日常メモ"]', "2026-11-12T00:00:00Z", None),
    ("Notes/b1.md", "[]", "2026-11-20T00:00:00Z", None),
    ("Notes/b2.md", '["買い物"]', "2026-11-25T00:00:00Z", None),
    ("Notes/bad.md", "", "2026-11-15T00:00:00Z", None),
    ("Notes/del.md", '["日常"]', "2026-11-28T00:00:00Z", "2026-11-29T00:00:00Z"),
]
TELEGRAM_FIXTURES = [
    ("tg-1", '["日常"]', "2026-11-11T00:00:00Z", None),
    ("tg-2", "[]", "2026-11-21T00:00:00Z", None),
    ("tg-del", '["日常"]', "2026-11-27T00:00:00Z", "2026-11-29T00:00:00Z"),
]


def seed(db):
    for path, tags, updated_at, deleted_at in NOTE_FIXTURES:
        insert_row(db, "notes", {
            "id": path, "path": path, "title": path,
            "content": "本文", "content_hash": f"h-{path}",
            "imported_at": "2026-10-01T00:00:00Z", "updated_at": updated_at,
            "tags_json": tags, "ai_allowed": 1, "deleted_at": deleted_at,
        })
    for i, (tg_id, tags, updated_at, deleted_at) in enumerate(TELEGRAM_FIXTURES):
        insert_row(db, "telegram_notes", {
            "id": tg_id, "title": tg_id, "content": "x", "content_hash": f"h-{tg_id}",
            "updated_at": updated_at, "tags_json": tags, "ai_allowed": 1,
            "chat_id": "fixture", "message_id": i + 1, "deleted_at": deleted_at,
        })
    db.commit()


def like_pattern(prefix):
    if not prefix:
        return None
    return re.sub(r"[\\%_]", lambda m: "\\" + m.group(0), prefix) + "%"


def run_count(db, count_sql, prefix="", tag=None, after=None, before=None):
    pattern = like_pattern(prefix)
    binds = (pattern, pattern, tag, tag, after, after, before, before,
             pattern, tag, tag, after, after, before, before)
    return db.execute(count_sql, binds).fetchone()[0]


def run_list_total(db, list_count_sql, prefix=""):
    pattern = like_pattern(prefix)
    return db.execute(list_count_sql, (pattern, pattern, pattern)).fetchone()[0]


def main():
    source, count_sql = extract_sql("async function countNotes")
    _, list_count_sql = extract_sql("async function listNotes", occurrence=1)

    # The handler reads all four filters and answers with a bare count.
    handler_at = source.find("async function countNotes")
    handler = source[handler_at:source.find("async function listNotes", handler_at)]
    for param in ("prefix", "tag", "updatedAfter", "updatedBefore"):
        if f'searchParams.get("{param}")' not in handler:
            fail(f"countNotes does not read the {param} parameter")
    if "return json({ count:" not in handler:
        fail("countNotes does not answer with a { count } object")

    # Route registration: the exact count route must precede the generic
    # /api/notes/<path> GET handler, or "count" is read as a note path.
    count_route = source.find('url.pathname === "/api/notes/count"')
    generic_get = source.find('request.method === "GET" && url.pathname.startsWith("/api/notes/")')
    if count_route < 0:
        fail("the /api/notes/count route is not registered")
    if generic_get < 0 or count_route > generic_get:
        fail("/api/notes/count must be registered before the generic note GET handler")

    db = sqlite3.connect(":memory:")
    db.executescript(SCHEMA.read_text(encoding="utf-8"))
    seed(db)

    cases = [
        # (kwargs, expected, label)
        ({}, 8, "no filters counts live notes + telegram (deleted excluded)"),
        ({"prefix": "Notes/a"}, 3, "prefix narrows to matching notes and excludes telegram"),
        ({"prefix": "Notes/"}, 6, "folder prefix excludes telegram"),
        ({"tag": "日常"}, 3, "tag matches exact elements across notes and telegram"),
        ({"tag": "買い物"}, 2, "second tag"),
        ({"tag": "日"}, 0, "a substring of a tag is not a match"),
        ({"tag": "存在しない"}, 0, "unknown tag"),
        ({"after": "2026-11-12T00:00:00Z", "before": "2026-11-20T00:00:00Z"}, 4,
         "updated range includes both boundary rows"),
        ({"after": "2026-11-21T00:00:00Z"}, 2, "updatedAfter alone (deleted newest note excluded)"),
        ({"before": "2026-11-10T00:00:00Z"}, 1, "updatedBefore alone"),
        ({"prefix": "Notes/", "tag": "日常"}, 2, "prefix and tag combine"),
        ({"tag": "日常", "after": "2026-11-11T00:00:00Z"}, 2, "tag and range combine"),
    ]
    for kwargs, expected, label in cases:
        got = run_count(db, count_sql, **kwargs)
        if got != expected:
            fail(f"{label}: expected {expected}, got {got}")

    # Without extra filters the count agrees with the list's totalCount
    # on the same fixtures, with and without a prefix.
    for prefix in ("", "Notes/a", "Notes/"):
        counted = run_count(db, count_sql, prefix=prefix)
        listed = run_list_total(db, list_count_sql, prefix=prefix)
        if counted != listed:
            fail(f"count/list disagreement at prefix {prefix!r}: count={counted} list={listed}")

    print(
        "PASS: notes count answers the list's live universe under prefix, "
        "exact-element tag, and inclusive updated-range filters (malformed "
        "tags_json and deleted rows handled), and agrees with the list's "
        "totalCount with and without a prefix."
    )


if __name__ == "__main__":
    main()
