import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Behavioural tests for POST /api/sync/export (exportSyncNotes). The
// function is extracted from the Worker bundle (the established pattern for
// this repository) and run against a fake note store, covering the PR #168
// style resolution the endpoint gained: each requested id is resolved by
// the note's current path first and by its creation-time id second,
// unresolved ids are reported in `missing` instead of silently vanishing,
// and a note reached through several ids is returned only once.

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

const exportBlock = sliceFunction("async function exportSyncNotes(request, env)");
assert.match(exportBlock, /missing/, "export must report unresolved ids as missing");
assert.match(exportBlock, /WHERE path = \?/, "export must look notes up by their current path");

function noteRow(id, path, extra = {}) {
  return {
    id,
    path,
    title: "題",
    content: "本文",
    contentHash: "hash",
    updatedAt: "2026-11-01T00:00:00Z",
    knowledgeType: "unknown",
    knowledgeScope: "project",
    archivedAt: null,
    source: "obsidian",
    ...extra
  };
}

const MOVED = noteRow("Notes/Inbox/旧名.md", "Notes/私について/私について.md");
const PLAIN = noteRow("Notes/そのまま.md", "Notes/そのまま.md");
const ARCHIVED_MOVED = noteRow("Notes/Inbox/アーカイブ旧.md", "Notes/保管/アーカイブ.md", { archivedAt: "2026-11-02T00:00:00Z" });
const TELEGRAM = noteRow("tg:123", null, { source: "telegram" });

function makeDb() {
  const notes = [MOVED, PLAIN, ARCHIVED_MOVED];
  const telegramNotes = [TELEGRAM];
  return {
    prepare(sql) {
      let args = [];
      const statement = {
        bind(...bindArgs) { args = bindArgs; return statement; },
        async first() {
          if (sql.includes("WHERE path = ?")) {
            return notes.find((note) => note.path === args[0]) ?? null;
          }
          if (sql.includes("UNION ALL") && sql.includes("WHERE id = ?")) {
            return notes.find((note) => note.id === args[0])
              ?? telegramNotes.find((note) => note.id === args[1])
              ?? null;
          }
          throw new Error("Unexpected query: " + sql);
        }
      };
      return statement;
    }
  };
}

async function runExport(ids) {
  const run = new Function(
    "request", "env", "readJson", "json", "stableId",
    `return (async () => {\n${exportBlock}\nreturn exportSyncNotes(request, env);\n})();`
  );
  const response = await run(
    { body: { ids } },
    { DB: makeDb() },
    async (request) => request.body,
    (body, status = 200) => ({ status, json: async () => body }),
    (path) => path.normalize("NFC").replaceAll("\\", "/")
  );
  return { status: response.status, body: await response.json() };
}

// The current path resolves a note whose id still names its creation path.
{
  const { status, body } = await runExport(["Notes/私について/私について.md"]);
  assert.equal(status, 200);
  assert.deepEqual(body.notes.map((note) => note.id), [MOVED.id]);
  assert.deepEqual(body.missing, []);
}

// The creation-time id keeps working exactly as before.
{
  const { status, body } = await runExport(["Notes/Inbox/旧名.md"]);
  assert.equal(status, 200);
  assert.deepEqual(body.notes.map((note) => note.id), [MOVED.id]);
  assert.deepEqual(body.missing, []);
}

// An unknown id is reported in missing; the request as a whole succeeds.
{
  const { status, body } = await runExport(["Notes/存在しない.md"]);
  assert.equal(status, 200);
  assert.deepEqual(body.notes, []);
  assert.deepEqual(body.missing, ["Notes/存在しない.md"]);
}

// The same note reached through its current path and its creation id is
// returned once, and a repeated unknown id is listed once.
{
  const { body } = await runExport([
    "Notes/私について/私について.md",
    "Notes/Inbox/旧名.md",
    "Notes/存在しない.md",
    "Notes/私について/私について.md",
    "Notes/存在しない.md"
  ]);
  assert.deepEqual(body.notes.map((note) => note.id), [MOVED.id]);
  assert.deepEqual(body.missing, ["Notes/存在しない.md"]);
}

// Telegram notes still resolve through the id fallback.
{
  const { body } = await runExport(["tg:123"]);
  assert.deepEqual(body.notes.map((note) => note.id), ["tg:123"]);
  assert.deepEqual(body.missing, []);
}

// Archived notes are part of export, including by their current path.
{
  const { body } = await runExport(["Notes/保管/アーカイブ.md"]);
  assert.deepEqual(body.notes.map((note) => note.id), [ARCHIVED_MOVED.id]);
  assert.equal(body.notes[0].archivedAt, "2026-11-02T00:00:00Z");
}

// A mixed request keeps the resolvable notes in request order.
{
  const { body } = await runExport(["Notes/そのまま.md", "Notes/無い.md", "Notes/Inbox/旧名.md"]);
  assert.deepEqual(body.notes.map((note) => note.id), [PLAIN.id, MOVED.id]);
  assert.deepEqual(body.missing, ["Notes/無い.md"]);
}

// The input contract is unchanged: over-limit and malformed ids are 400.
{
  const tooMany = await runExport(Array.from({ length: 21 }, (_, i) => `Notes/x${i}.md`));
  assert.equal(tooMany.status, 400);
  const run = new Function(
    "request", "env", "readJson", "json", "stableId",
    `return (async () => {\n${exportBlock}\nreturn exportSyncNotes(request, env);\n})();`
  );
  const malformed = await run(
    { body: { ids: "Notes/そのまま.md" } },
    { DB: makeDb() },
    async (request) => request.body,
    (body, status = 200) => ({ status, json: async () => body }),
    (path) => path
  );
  assert.equal(malformed.status, 400);
}

console.log("PASS: sync export resolves current paths before ids, reports missing ids, and deduplicates notes.");
