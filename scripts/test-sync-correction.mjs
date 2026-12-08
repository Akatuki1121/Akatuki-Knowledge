import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

// Behavioural tests for POST /api/notes/<path>/correction (correctNote).
// The handler and its real helpers are extracted from the Worker bundle
// (the established pattern for this repository) and run against a fake
// note store. The route reference resolves like export (PR #241): the
// note's current path first, then its creation-time id, so a moved note
// stays correctable at the path it lives at now, while everything
// downstream (the revision row, the update, the response) keeps using
// the note's real id.

const rawSource = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
const source = rawSource.replace(/\\u([0-9a-fA-F]{4})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 16)));

function sliceFunction(signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `Could not find ${signature} in the Worker bundle`);
  const open = source.indexOf("{", start);
  let depth = 0;
  let quote = null;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces while extracting ${signature}`);
}

const blocks = [
  sliceFunction("function stableId(path)"),
  sliceFunction("function frontmatterTags(content)"),
  sliceFunction("function extractTags(content, supplied)"),
  sliceFunction("function noteIdFromRoute(url, suffix = \"\")"),
  sliceFunction("async function locateNote(env, id2)"),
  sliceFunction("async function correctNote(request, url, env)")
];
const correctBlock = blocks.at(-1);
assert.match(correctBlock, /WHERE path = \?/, "correction must look notes up by their current path");
assert.ok(
  correctBlock.indexOf("SELECT id FROM notes WHERE path = ?") < correctBlock.indexOf("await locateNote(env, id2)"),
  "correction must resolve the current path before the legacy id"
);

const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");

function noteRow(id, path, content, extra = {}) {
  return {
    id,
    path,
    title: "題",
    content,
    content_hash: sha256Hex(content),
    sync_uuid: "uuid-" + id,
    ai_allowed: 1,
    review_state: "ready",
    tags_json: "[]",
    deleted_at: null,
    ...extra
  };
}

function makeDb() {
  const db = {
    notes: [
      noteRow("Notes/Inbox/旧.md", "Notes/現在/新.md", "旧本文"),
      noteRow("Notes/そのまま.md", "Notes/そのまま.md", "そのまま本文"),
      noteRow("Notes/Inbox/眠る.md", "Notes/保管/眠る.md", "保管本文", { deleted_at: "2026-12-01T00:00:00Z" })
    ],
    telegramNotes: [
      { id: "tg:123", path: null, title: "tg題", content: "tg本文", content_hash: sha256Hex("tg本文"), ai_allowed: 1, review_state: "ready", tags_json: "[]", deleted_at: null }
    ],
    revisions: [],
    telegramRevisions: [],
    prepare(sql) {
      let args = [];
      const statement = {
        sql,
        bind(...bindArgs) { args = bindArgs; statement.args = bindArgs; return statement; },
        async first() {
          if (sql.includes("SELECT id FROM notes WHERE path = ?")) {
            const row = db.notes.find((note) => note.path === args[0] && !note.deleted_at);
            return row ? { id: row.id } : null;
          }
          if (sql.includes("SELECT id FROM telegram_notes WHERE id = ?")) {
            const row = db.telegramNotes.find((note) => note.id === args[0] && !note.deleted_at);
            return row ? { id: row.id } : null;
          }
          if (sql.includes("SELECT id FROM notes WHERE id = ?")) {
            const row = db.notes.find((note) => note.id === args[0] && !note.deleted_at);
            return row ? { id: row.id } : null;
          }
          if (sql.includes("FROM notes WHERE id = ?")) {
            return db.notes.find((note) => note.id === args[0] && !note.deleted_at) ?? null;
          }
          if (sql.includes("FROM telegram_notes WHERE id = ?")) {
            return db.telegramNotes.find((note) => note.id === args[0] && !note.deleted_at) ?? null;
          }
          throw new Error("Unexpected query: " + sql);
        },
        async run() { return { meta: { changes: 1 } }; }
      };
      return statement;
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) {
        const [a, b, c, d, e, f] = statement.args || [];
        if (statement.sql.startsWith("INSERT INTO note_revisions")) {
          db.revisions.push({ note_id: a, path: b, title: c, content: d, content_hash: e, saved_at: f });
        } else if (statement.sql.startsWith("INSERT INTO telegram_note_revisions")) {
          db.telegramRevisions.push({ note_id: a, title: b, content: c, content_hash: d, saved_at: e });
        } else if (statement.sql.startsWith("UPDATE notes SET title = ?")) {
          const row = db.notes.find((note) => note.id === f);
          if (row) { row.title = a; row.content = b; row.content_hash = c; row.tags_json = e; }
        } else if (statement.sql.startsWith("UPDATE telegram_notes SET title = ?")) {
          const row = db.telegramNotes.find((note) => note.id === f);
          if (row) { row.title = a; row.content = b; row.content_hash = c; row.tags_json = e; }
        }
        results.push({ meta: { changes: 1 } });
      }
      return results;
    }
  };
  return db;
}

async function runCorrection(db, reference, body) {
  const run = new Function(
    "request", "url", "env", "readJson", "json", "sha256", "prepareSyncJob", "MAX_NOTE_CHARS", "__name", "__name6",
    `return (async () => {\n${blocks.join("\n")}\nreturn correctNote(request, url, env);\n})();`
  );
  const response = await run(
    { body },
    new URL("https://internal/api/notes/" + encodeURIComponent(reference) + "/correction"),
    { DB: db },
    async (request) => request.body,
    (payload, status = 200) => ({ status, json: async () => payload }),
    async (value) => sha256Hex(value),
    async () => null,
    5e5,
    (fn) => fn,
    (fn) => fn
  );
  return { status: response.status, body: await response.json() };
}

// A moved note corrects at its current path; the update, the revision,
// and the response all carry the note's real (creation-time) id.
{
  const db = makeDb();
  const { status, body } = await runCorrection(db, "Notes/現在/新.md", { content: "新しい本文" });
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.id, "Notes/Inbox/旧.md");
  const row = db.notes.find((note) => note.id === "Notes/Inbox/旧.md");
  assert.equal(row.content, "新しい本文");
  assert.equal(row.content_hash, sha256Hex("新しい本文"));
  assert.equal(db.revisions.length, 1);
  assert.equal(db.revisions[0].note_id, "Notes/Inbox/旧.md");
  assert.equal(db.revisions[0].path, "Notes/現在/新.md");
  assert.equal(db.revisions[0].content, "旧本文");
}

// The creation-time id keeps working exactly as before.
{
  const db = makeDb();
  const { status, body } = await runCorrection(db, "Notes/Inbox/旧.md", { content: "id経由の本文" });
  assert.equal(status, 200);
  assert.equal(body.id, "Notes/Inbox/旧.md");
  assert.equal(db.notes.find((note) => note.id === "Notes/Inbox/旧.md").content, "id経由の本文");
}

// An unmoved note corrects at its path (which is also its id).
{
  const db = makeDb();
  const { status } = await runCorrection(db, "Notes/そのまま.md", { content: "更新本文" });
  assert.equal(status, 200);
  assert.equal(db.notes.find((note) => note.id === "Notes/そのまま.md").content, "更新本文");
}

// Unknown references are a 404, and so is an archived note's current path.
{
  const db = makeDb();
  const missing = await runCorrection(db, "Notes/存在しない.md", { content: "x" });
  assert.equal(missing.status, 404);
  const archived = await runCorrection(db, "Notes/保管/眠る.md", { content: "x" });
  assert.equal(archived.status, 404);
}

// Identical content stays an unchanged no-op, whichever reference is used.
{
  const db = makeDb();
  const { status, body } = await runCorrection(db, "Notes/現在/新.md", { content: "旧本文" });
  assert.equal(status, 200);
  assert.equal(body.unchanged, true);
  assert.equal(db.revisions.length, 0);
}

// Telegram notes still resolve through the id fallback.
{
  const db = makeDb();
  const { status, body } = await runCorrection(db, "tg:123", { content: "tg新本文" });
  assert.equal(status, 200);
  assert.equal(body.id, "tg:123");
  assert.equal(db.telegramNotes[0].content, "tg新本文");
  assert.equal(db.telegramRevisions.length, 1);
}

console.log("PASS: correction resolves current paths before ids, keeps id addressing, and writes revisions under the real id.");
