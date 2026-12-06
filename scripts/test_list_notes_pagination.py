#!/usr/bin/env python3
"""Behavioural test for GET /api/notes pagination (listNotes).

listNotes used to return only the newest `limit` rows with no total and
no way to continue, so anything older was indistinguishable from
nonexistent. It now answers in the manifest's shape: `totalCount` for
the (prefix-filtered) whole list and a `nextCursor` that walks the rest
in updated_at DESC, id ASC order until it comes back null. The total is
computed on the first page only; cursor pages answer null instead of
rescanning both tables for a number walking callers already have.

This test extracts both SQL templates (page and count) from
src/index.js, runs them against production-shaped fixtures in sqlite,
and replays the Worker's paging procedure exactly (fetch limit + 1,
drop the extra row, build the next cursor from the last row's
(updated_at, id)). The fixtures include a cluster of five notes sharing
one updated_at across a page boundary, telegram notes interleaved in
the ordering, a deleted note that must stay invisible and uncounted,
and a prefixed folder paginated separately.
"""
import re
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "src" / "index.js"
SCHEMA = ROOT / "schema-snapshots" / "live-d1-schema-2026-10-19.sql"

PAGE = 10


def fail(message):
    print(f"FAIL: {message}")
    raise SystemExit(1)


def extract_sqls():
    source = SOURCE.read_text(encoding="utf-8")
    anchor = source.find("async function listNotes")
    if anchor < 0:
        fail("listNotes not found in src/index.js")
    templates = re.findall(r"env\.DB\.prepare\(`([\s\S]*?)`\)", source[anchor:])
    if len(templates) < 2:
        fail("listNotes should prepare the page query and the count query")
    page_sql = templates[0].replace("\\\\", "\\")
    count_sql = templates[1].replace("\\\\", "\\")
    for sql in (page_sql, count_sql):
        if "${" in sql:
            fail("unexpanded placeholder left in extracted SQL")
    if "COUNT(*)" not in count_sql or "totalCount" not in count_sql:
        fail("second query in listNotes is not the totalCount query")
    return source[anchor:], page_sql, count_sql


def like_pattern(prefix):
    if not prefix:
        return None
    return re.sub(r"[\\%_]", lambda m: "\\" + m.group(0), prefix) + "%"


def fetch_page(db, page_sql, count_sql, prefix, limit, cursor_key=None):
    """Replay the Worker: limit + 1 rows, drop the extra, cursor from the
    last kept row. The count query runs on the first page only (no cursor
    key); cursor pages report totalCount as null."""
    pattern = like_pattern(prefix)
    cu, cid = cursor_key if cursor_key else (None, None)
    cursor = db.execute(
        page_sql,
        (pattern, pattern, cu, cu, cu, cid,
         pattern, cu, cu, cu, cid, limit + 1),
    )
    columns = [desc[0] for desc in cursor.description]
    rows = [dict(zip(columns, row)) for row in cursor.fetchall()]
    total = None
    if cursor_key is None:
        total = db.execute(count_sql, (pattern, pattern, pattern)).fetchone()[0]
    has_more = len(rows) > limit
    if has_more:
        rows.pop()
    next_cursor = None
    if has_more and rows:
        next_cursor = (rows[-1]["updated_at"], rows[-1]["id"])
    return rows, total, next_cursor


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


# (id, updated_at) for the live fixture rows, deliberately unordered.
NOTE_FIXTURES = [
    ("Notes/a14.md", "2026-11-12T00:00:00Z"),
    ("Notes/c3.md", "2026-11-19T00:00:00Z"),
    ("Notes/a01.md", "2026-11-27T00:00:00Z"),
    ("Notes/対象/x1.md", "2026-11-07T00:00:00Z"),
    ("Notes/a09.md", "2026-11-17T00:00:00Z"),
    ("Notes/c1.md", "2026-11-19T00:00:00Z"),
    ("Notes/a17.md", "2026-11-08T00:00:00Z"),
    ("Notes/a05.md", "2026-11-22T00:00:00Z"),
    ("Notes/c5.md", "2026-11-19T00:00:00Z"),
    ("Notes/a11.md", "2026-11-15T00:00:00Z"),
    ("Notes/a03.md", "2026-11-24T00:00:00Z"),
    ("Notes/a18.md", "2026-11-05T00:00:00Z"),
    ("Notes/c2.md", "2026-11-19T00:00:00Z"),
    ("Notes/a07.md", "2026-11-20T00:00:00Z"),
    ("Notes/a13.md", "2026-11-13T00:00:00Z"),
    ("Notes/対象/x2.md", "2026-11-06T00:00:00Z"),
    ("Notes/a16.md", "2026-11-09T00:00:00Z"),
    ("Notes/c4.md", "2026-11-19T00:00:00Z"),
    ("Notes/a02.md", "2026-11-25T00:00:00Z"),
    ("Notes/a10.md", "2026-11-16T00:00:00Z"),
    ("Notes/a06.md", "2026-11-21T00:00:00Z"),
    ("Notes/a15.md", "2026-11-11T00:00:00Z"),
    ("Notes/a04.md", "2026-11-23T00:00:00Z"),
    ("Notes/a08.md", "2026-11-18T00:00:00Z"),
    ("Notes/a12.md", "2026-11-14T00:00:00Z"),
]
TELEGRAM_FIXTURES = [
    ("tg-a", "2026-11-26T00:00:00Z"),
    ("tg-b", "2026-11-10T00:00:00Z"),
    ("tg-c", "2026-10-01T00:00:00Z"),
]


def seed(db):
    for path, updated_at in NOTE_FIXTURES:
        insert_row(db, "notes", {
            "id": path, "path": path, "title": path,
            "content": "本文", "content_hash": f"h-{path}",
            "imported_at": "2026-10-01T00:00:00Z", "updated_at": updated_at,
            "ai_allowed": 1, "deleted_at": None,
        })
    # The deleted note is the newest of all and must never show or count.
    insert_row(db, "notes", {
        "id": "Notes/del.md", "path": "Notes/del.md", "title": "削除済み",
        "content": "x", "content_hash": "h-del",
        "imported_at": "2026-10-01T00:00:00Z", "updated_at": "2026-11-28T00:00:00Z",
        "ai_allowed": 1, "deleted_at": "2026-11-29T00:00:00Z",
    })
    for i, (tg_id, updated_at) in enumerate(TELEGRAM_FIXTURES):
        insert_row(db, "telegram_notes", {
            "id": tg_id, "title": tg_id, "content": "x", "content_hash": f"h-{tg_id}",
            "updated_at": updated_at, "ai_allowed": 1,
            "chat_id": "fixture", "message_id": i + 1, "deleted_at": None,
        })
    db.commit()


def expected_order():
    rows = [{"id": i, "updated_at": u} for i, u in NOTE_FIXTURES + TELEGRAM_FIXTURES]
    rows.sort(key=lambda r: r["id"])
    rows.sort(key=lambda r: r["updated_at"], reverse=True)
    return [r["id"] for r in rows]


def walk(db, page_sql, count_sql, prefix, limit):
    ids = []
    totals = []
    cursor_key = None
    pages = 0
    while True:
        rows, total, cursor_key = fetch_page(db, page_sql, count_sql, prefix, limit, cursor_key)
        ids.extend(row["id"] for row in rows)
        totals.append(total)
        pages += 1
        if cursor_key is None:
            return ids, totals, pages
        if pages > 50:
            fail("pagination did not terminate")


def main():
    fn_source, page_sql, count_sql = extract_sqls()
    if 'searchParams.get("cursor")' not in fn_source:
        fail("listNotes does not read the cursor query parameter")
    if "nextCursor" not in fn_source or "totalCount" not in fn_source:
        fail("listNotes response does not carry totalCount / nextCursor")

    db = sqlite3.connect(":memory:")
    db.executescript(SCHEMA.read_text(encoding="utf-8"))
    seed(db)

    expected = expected_order()
    total_expected = len(expected)
    if total_expected != 28:
        fail(f"fixture broken: expected 28 live rows, built {total_expected}")

    # Walking with a small page reaches every row exactly once, in the
    # documented order, and ends with a null cursor.
    ids, totals, pages = walk(db, page_sql, count_sql, "", PAGE)
    if ids != expected:
        fail(f"cursor walk order/coverage mismatch:\n got {ids}\nwant {expected}")
    if len(set(ids)) != len(ids):
        fail("cursor walk returned a row twice")
    if totals[0] != total_expected or any(total is not None for total in totals[1:]):
        fail(f"totalCount must be the total on page 1 and null afterwards: {totals}")
    if pages != 3:
        fail(f"28 rows at 10 per page should take 3 pages, took {pages}")
    if "Notes/del.md" in ids:
        fail("deleted note leaked into the list")

    # The tie cluster (five notes at 2026-11-19) straddles the first page
    # boundary; the walk above already proves none were skipped or doubled.

    # A page size above the total returns everything with no next cursor.
    rows, total, next_cursor = fetch_page(db, page_sql, count_sql, "", 100)
    if [row["id"] for row in rows] != expected or total != total_expected or next_cursor is not None:
        fail("single-page listing should return all rows, the total, and no cursor")

    # A cursor at the very last row yields an empty page and no cursor;
    # as a cursor page it reports no total.
    rows, total, next_cursor = fetch_page(
        db, page_sql, count_sql, "", PAGE,
        ("2026-10-01T00:00:00Z", "tg-c"),
    )
    if rows or next_cursor is not None or total is not None:
        fail("cursor at the last row should return an empty final page with a null total")

    # Prefix narrows both the rows and the total, and paginates on its own.
    ids, totals, pages = walk(db, page_sql, count_sql, "Notes/対象/", 1)
    if ids != ["Notes/対象/x1.md", "Notes/対象/x2.md"]:
        fail(f"prefixed walk mismatch: {ids}")
    if totals != [2, None] or pages != 2:
        fail(f"prefixed total/pages mismatch: totals={totals} pages={pages}")

    print(
        "PASS: notes list pagination walks all 28 rows exactly once in "
        "updated_at/id order (tie cluster across a page boundary included), "
        "reports the totalCount on the first page only (null on cursor "
        "pages), ends with a null cursor, and keeps prefix filtering "
        "consistent between rows and total."
    )


if __name__ == "__main__":
    main()
