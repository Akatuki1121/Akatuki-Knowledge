import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createSyncOutbox } from "../src/sync-outbox.mjs";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
const start = source.indexOf("async function syncNotes(request, env) {");
const marker = '__name(syncNotes, "syncNotes");';
const end = source.indexOf(marker, start);
assert.ok(start >= 0 && end > start, "Could not extract syncNotes from the Worker bundle");
const syncNotesSource = source.slice(start, end);
const identityMigration = await readFile(new URL("../migrations/0015_yaos_file_identity_map.sql", import.meta.url), "utf8");
assert.match(identityMigration, /file_id TEXT PRIMARY KEY/);
assert.match(identityMigration, /sync_uuid TEXT NOT NULL UNIQUE/);
assert.match(identityMigration, /note_id TEXT NOT NULL UNIQUE/);
assert.match(identityMigration, /classification IN \('deferred', 'needs_review'\)/);
const holdsMigration = await readFile(new URL("../migrations/0023_yaos_sync_unidentified_holds.sql", import.meta.url), "utf8");
assert.match(holdsMigration, /CREATE TABLE IF NOT EXISTS yaos_sync_unidentified_holds/);
assert.match(holdsMigration, /PRIMARY KEY \(path, content_hash, reason\)/);
assert.match(holdsMigration, /occurrences INTEGER NOT NULL DEFAULT 1/);

function readUuid(content) {
  const fm = String(content || "").slice(0, 4000).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return fm?.[1].match(/^id:\s*["']?([0-9A-Za-z-]+)["']?\s*$/m)?.[1] ?? null;
}
function isValidSyncUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
function makeDb(initialNotes = [], initialMappings = []) {
  const stats = { first: 0, all: 0, run: 0, batch: 0 };
  const notes = structuredClone(initialNotes);
  const mappings = structuredClone(initialMappings);
  const reviews = [];
  const holds = [];
  const revisions = [];
  const jobs = [];
  const db = {
    notes, mappings, reviews, holds, revisions, jobs, stats,
    async batch(statements) {
      stats.batch++;
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return this; },
        async first() {
          stats.first++;
          if (sql.includes("FROM note_archive_events")) return { archive_event_id: 1, previous_ai_allowed: 1, previous_review_state: "ready" };
          if (sql.includes("FROM note_revisions") && sql.includes("content_hash = ?")) return revisions.some((r) => r.note_id === values[0] && r.content_hash === values[1]) ? { revision_id: 1 } : null;
          if (sql.includes("FROM note_revisions")) return revisions.length ? { content: revisions.at(-1).content } : null;
          if (sql.includes("FROM yaos_file_identity_map WHERE last_path = ? AND file_id <> ?")) return mappings.find((m) => m.last_path === values[0] && m.file_id !== values[1]) ?? null;
          if (sql.includes("FROM yaos_file_identity_map")) {
            const rows = await this.all();
            return rows.results[0] ?? null;
          }
          if (sql.includes("FROM notes WHERE path = ?") && sql.includes("id <> ?")) return notes.find((n) => n.path === values[0] && n.id !== values[1] && !n.deleted_at) ?? null;
          if (sql.includes("FROM notes WHERE path = ?")) return notes.find((n) => n.path === values[0]) ?? null;
          if (sql.includes("FROM notes WHERE id = ?")) return notes.find((n) => n.id === values[0]) ?? null;
          if (sql.includes("FROM yaos_sync_jobs") && sql.includes("entity_id = ?")) return jobs.find((j) => j.entity_id === values[0] && ["pending", "processing"].includes(j.status)) ?? null;
          if (sql.includes("FROM yaos_sync_jobs") && sql.includes("json_extract")) return jobs.find((j) => j.path === values[0] && ["pending", "processing"].includes(j.status)) ?? null;
          throw new Error("Unexpected first SQL: " + sql);
        },
        async all() {
          stats.all++;
          if (sql.includes("FROM yaos_sync_identity_review")) {
            const classification = sql.match(/classification = '([^']+)'/)?.[1];
            const reason = sql.match(/reason = '([^']+)'/)?.[1];
            const reasons = sql.includes("reason IN")
              ? [...sql.matchAll(/'([^']+)'/g)].map((match) => match[1])
              : null;
            const fileId = sql.includes("file_id = ?") ? values[0] : undefined;
            return { results: reviews.filter((r) =>
              (classification === undefined || r.classification === classification) &&
              (reason === undefined || r.reason === reason) &&
              (!reasons || reasons.includes(r.reason)) &&
              (fileId === undefined || r.file_id === fileId)
            ).map((r) => ({ ...r })) };
          }
          if (sql.includes("FROM yaos_sync_jobs") && sql.includes("status = 'dead'")) return { results: jobs.filter((j) => j.entity_id === values[0] && j.status === "dead").map((j) => ({ ...j })) };
          if (sql.includes("FROM yaos_file_identity_map m INNER JOIN notes n")) {
            return { results: mappings.filter((m) => notes.some((n) => n.id === m.note_id && n.deleted_at)).map((m) => ({ ...m })) };
          }
          if (sql.includes("FROM yaos_file_identity_map")) {
            const [fileId, noteId, syncUuid] = values;
            return { results: mappings.filter((m) =>
              (fileId && m.file_id === fileId) || (noteId && m.note_id === noteId) || (syncUuid && m.sync_uuid === syncUuid)
            ).map((m) => ({ ...m })) };
          }
          if (sql.includes("FROM notes WHERE id = ? OR path = ?")) {
            return { results: notes.filter((n) => n.id === values[0] || n.path === values[1]).map((n) => ({ ...n })) };
          }
          if (sql.includes("FROM notes WHERE sync_uuid = ?")) return { results: notes.filter((n) => n.sync_uuid === values[0]).map((n) => ({ ...n })) };
          if (sql.includes("FROM notes")) return { results: notes.map((n) => ({ ...n })) };
          throw new Error("Unexpected all SQL: " + sql);
        },
        async run() {
          stats.run++;
          const v = values;
          if (sql.startsWith("INSERT INTO yaos_sync_unidentified_holds")) {
            const row = { path: v[0], content_hash: v[1], reason: v[2], first_received_at: v[3], last_received_at: v[4], occurrences: 1 };
            const existing = holds.find((h) => h.path === row.path && h.content_hash === row.content_hash && h.reason === row.reason);
            if (existing) {
              existing.last_received_at = row.last_received_at;
              existing.occurrences++;
            } else holds.push(row);
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("INSERT INTO yaos_sync_identity_review")) {
            const row = { file_id: v[0], path: v[1], content_hash: v[2], classification: v[3], reason: v[4], first_seen_at: v[5], last_seen_at: v[6] };
            const existing = reviews.find((r) => r.file_id === row.file_id);
            if (existing) Object.assign(existing, row, { first_seen_at: existing.first_seen_at });
            else reviews.push(row);
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("UPDATE note_archive_events")) return { meta: { changes: 1 } };
          if (sql.startsWith("DELETE FROM agent_memory_suppressions")) return { meta: { changes: 1 } };
          if (sql.startsWith("DELETE FROM yaos_sync_identity_review")) {
            const reason = sql.match(/reason = '([^']+)'/)?.[1];
            const before = reviews.length;
            for (let i = reviews.length - 1; i >= 0; i--) {
              if (reviews[i].file_id === v[0] && (reason === undefined || reviews[i].reason === reason)) reviews.splice(i, 1);
            }
            return { meta: { changes: before - reviews.length } };
          }
          if (sql.startsWith("INSERT INTO yaos_file_identity_map")) {
            const row = { file_id: v[0], sync_uuid: v[1], note_id: v[2], last_path: v[3], created_at: v[4], updated_at: v[5] };
            const sameFile = mappings.find((m) => m.file_id === row.file_id);
            if (sameFile && sql.includes("ON CONFLICT(file_id) DO UPDATE")) {
              if (sameFile.note_id !== row.note_id || sameFile.sync_uuid !== row.sync_uuid) throw new Error("UNIQUE constraint failed");
              sameFile.last_path = row.last_path;
              sameFile.updated_at = row.updated_at;
              return { meta: { changes: 1 } };
            }
            if (mappings.some((m) => m.file_id === row.file_id || m.note_id === row.note_id || m.sync_uuid === row.sync_uuid)) throw new Error("UNIQUE constraint failed");
            mappings.push(row);
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("UPDATE notes SET path = ? WHERE id = ? AND path = ? AND sync_uuid = ? AND content_hash = ?")) {
            const row = notes.find((n) => n.id === v[1] && n.path === v[2] && n.sync_uuid === v[3] && n.content_hash === v[4] && !n.deleted_at);
            const mapping = mappings.find((m) => m.file_id === v[5] && m.note_id === v[6] && m.sync_uuid === v[7] && m.last_path === v[8]);
            if (row && mapping) row.path = v[0];
            return { meta: { changes: row && mapping ? 1 : 0 } };
          }
          if (sql.startsWith("UPDATE yaos_file_identity_map")) {
            const row = mappings.find((m) => m.file_id === v[2] && m.note_id === v[3] && m.sync_uuid === v[4] && m.last_path === v[5]);
            if (row) { row.last_path = v[0]; row.updated_at = v[1]; }
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.startsWith("DELETE FROM yaos_sync_identity_review WHERE file_id = ? AND reason IN")) {
            const reasons = [...sql.matchAll(/'([^']+)'/g)].map((match) => match[1]);
            const before = reviews.length;
            for (let i = reviews.length - 1; i >= 0; i--) {
              if (reviews[i].file_id === v[0] && reasons.includes(reviews[i].reason)) reviews.splice(i, 1);
            }
            return { meta: { changes: before - reviews.length } };
          }
          if (sql.startsWith("DELETE FROM yaos_file_identity_map WHERE file_id = ? AND note_id = ? AND sync_uuid = ?")) {
            const index = mappings.findIndex((m) => m.file_id === v[0] && m.note_id === v[1] && m.sync_uuid === v[2]);
            if (index >= 0) mappings.splice(index, 1);
            return { meta: { changes: index >= 0 ? 1 : 0 } };
          }
          if (sql.startsWith("DELETE FROM yaos_file_identity_map WHERE note_id = ? OR sync_uuid = ?")) {
            const before = mappings.length;
            for (let i = mappings.length - 1; i >= 0; i--) {
              if (mappings[i].note_id === v[0] || (v[1] && mappings[i].sync_uuid === v[1])) mappings.splice(i, 1);
            }
            return { meta: { changes: before - mappings.length } };
          }
          if (sql.startsWith("UPDATE notes SET sync_uuid = ?")) {
            const row = notes.find((n) => n.id === v[1]);
            if (row && (!row.sync_uuid || row.sync_uuid === v[2])) row.sync_uuid = v[0];
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.startsWith("UPDATE notes SET path = ?, sync_uuid = ?, source_modified_at")) {
            const row = notes.find((n) => n.id === v[4]);
            if (row) Object.assign(row, { path: v[0], sync_uuid: v[1], source_modified_at: v[2], imported_at: v[3] });
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.startsWith("INSERT INTO yaos_sync_jobs")) {
            jobs.push({ job_id: jobs.length + 1, entity_type: v[1], entity_id: v[2], operation: v[3], payload_json: v[4], status: "pending", last_error: null });
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("INSERT INTO note_revisions")) {
            revisions.push({ note_id: v[0], path: v[1], title: v[2], content: v[3], content_hash: v[4], saved_at: v[5] });
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("UPDATE notes SET path = ?, sync_uuid = ?, title = ?, content = ?, content_hash = ?")) {
            const restoring = sql.includes("deleted_at IS NOT NULL");
            const row = notes.find((n) => n.id === (restoring ? v[11] : v[9]));
            if (row) Object.assign(row, {
              path: v[0], sync_uuid: v[1], title: v[2], content: v[3], content_hash: v[4],
              source_modified_at: v[5], imported_at: v[6], updated_at: v[7], tags_json: v[8],
              ...(restoring ? { ai_allowed: v[9], review_state: v[10] } : {}), deleted_at: null
            });
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.startsWith("UPDATE agent_memory_metadata")) return { meta: { changes: 0 } };
          if (sql.startsWith("INSERT INTO notes")) {
            const row = { id: v[0], path: v[1], sync_uuid: v[2], title: v[3], content: v[4], content_hash: v[5], source_modified_at: v[6], imported_at: v[7], updated_at: v[8], tags_json: v[9], deleted_at: null };
            if (notes.some((n) => n.id === row.id || n.path === row.path)) throw new Error("UNIQUE constraint failed");
            notes.push(row);
            return { meta: { changes: 1 } };
          }
          throw new Error("Unexpected run SQL: " + sql);
        }
      };
      return statement;
    }
  };
  return db;
}
const deps = {
  readJson: (request) => request.json(),
  json: (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
  stableId: (path) => path.normalize("NFC").replaceAll("\\", "/"),
  titleFrom: (path, supplied) => supplied || path.split("/").at(-1).replace(/\.md$/i, ""),
  sha256: async (text) => createHash("sha256").update(text).digest("hex"),
  extractTags: (_content, tags) => tags || [],
  inspectWholeContent: () => ({ credentials: false }),
  readUuid,
  isValidSyncUuid,
  __name: (fn) => fn,
  MAX_NOTES_PER_SYNC: 20,
  MAX_NOTE_CHARS: 500000,
  __name: (fn) => fn,
  __name6: (fn) => fn,
  RESERVED_ROOT: "__system",
  prepareSyncJob: createSyncOutbox({ readUuid, isValidSyncUuid, deterministicUuid: async (id) => hash(id).slice(0, 8) + "-0000-4000-8000-000000000000" }).prepareSyncJob
};
const syncNotes = new Function(...Object.keys(deps), "return (" + syncNotesSource + ");")(...Object.values(deps));
const uuidA = "123e4567-e89b-42d3-a456-426614174001";
const uuidB = "123e4567-e89b-42d3-a456-426614174002";
const now = "2026-10-28T00:00:00.000Z";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const note = (id, path, content, sync_uuid = uuidA, deleted_at = null) => ({
  id, path, title: path.split("/").at(-1).replace(/\.md$/i, ""), content, content_hash: hash(content),
  sync_uuid, source_modified_at: null, imported_at: now, updated_at: now, tags_json: "[]", deleted_at
});
const request = (notes, observations, observationComplete = true, vaultPull = false) => new Request("https://test/api/sync", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ notes, observations, observationComplete, vaultPull })
});
const observation = (fileId, path, content, deleted = false) => ({
  fileId, path, deleted, contentHash: deleted ? "" : hash(content), legacyId: readUuid(content)
});

{
  const db = makeDb();
  const content = "# New note\n\nfirst";
  const res = await syncNotes(request([{ fileId: "file-A", path: "Notes/a.md", content }], [observation("file-A", "Notes/a.md", content)]), { DB: db });
  const result = await res.json();
  assert.equal(res.status, 200);
  assert.equal(result.created, 1, "a complete observation with a new stable fileId creates a note");
  assert.equal(db.notes.length, 1);
  assert.ok(isValidSyncUuid(db.notes[0].sync_uuid));
  assert.equal(db.notes[0].sync_uuid === readUuid(content), false);
  assert.equal(db.mappings.length, 1);
  assert.equal(db.mappings[0].file_id, "file-A");
}

{
  const original = "# Existing\n\nversion one";
  const db = makeDb([note("Notes/a.md", "Notes/a.md", original)], [{ file_id: "file-A", sync_uuid: uuidA, note_id: "Notes/a.md", last_path: "Notes/a.md", created_at: now, updated_at: now }]);
  const edited = "# Existing\n\nversion two";
  const res = await syncNotes(request([{ fileId: "file-A", path: "Notes/a.md", content: edited }], [observation("file-A", "Notes/a.md", edited)]), { DB: db });
  const result = await res.json();
  assert.equal(result.updated, 1, "editing a mapped note updates the same D1 row");
  assert.equal(db.notes.length, 1);
  assert.equal(db.notes[0].content, edited);
  assert.equal(db.revisions.length, 1, "edits preserve a revision");
}

{
  const original = "# Existing\n\nversion one";
  const db = makeDb([note("Notes/a.md", "Notes/a.md", original)], [{ file_id: "file-A", sync_uuid: uuidA, note_id: "Notes/a.md", last_path: "Notes/a.md", created_at: now, updated_at: now }]);
  const moved = "# Existing\n\nversion one";
  const res = await syncNotes(request([{ fileId: "file-A", path: "Archive/a.md", content: moved }], [observation("file-A", "Archive/a.md", moved)]), { DB: db });
  const result = await res.json();
  assert.equal(result.updated, 1, "a stable fileId preserves identity across a rename");
  assert.equal(db.notes.length, 1);
  assert.equal(db.notes[0].path, "Archive/a.md");
  assert.equal(db.notes[0].id, "Notes/a.md", "the stable D1 row ID is preserved");
  assert.equal(db.mappings[0].last_path, "Archive/a.md");
}

{
  const content = "# Similar content\\n\\nshared text with an original ending";
  const copyContent = "# Similar content\\n\\nshared text with a slightly different ending";
  const db = makeDb([note("Notes/original.md", "Notes/original.md", content)], [{ file_id: "file-original", sync_uuid: uuidA, note_id: "Notes/original.md", last_path: "Notes/original.md", created_at: now, updated_at: now }]);
  const observations = [observation("file-original", "Notes/original.md", content), observation("file-copy", "Notes/copy.md", copyContent)];
  const res = await syncNotes(request([{ fileId: "file-copy", path: "Notes/copy.md", content: copyContent }], observations), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 1, "similar content with a distinct stable fileId is a new note, not an identity match");
  assert.equal(db.notes.length, 2);
  assert.notEqual(db.notes[0].sync_uuid, db.notes[1].sync_uuid);
  assert.equal(db.mappings.length, 2);
}

{
  const existingContent = "# Existing";
  const newContent = "# New on first scan";
  const db = makeDb([note("Notes/existing.md", "Notes/existing.md", existingContent)], []);
  const observations = [observation("file-existing", "Notes/existing.md", existingContent), observation("file-new", "Notes/new.md", newContent)];
  const res = await syncNotes(request([{ fileId: "file-new", path: "Notes/new.md", content: newContent }], observations), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 1, "a confirmed-new candidate can be created without remapping every unchanged D1 note");
  assert.equal(db.notes.length, 2);
  assert.equal(db.mappings.some((m) => m.file_id === "file-existing"), false, "unchanged non-candidate observations are not queried or remapped on every pull");
  assert.equal(db.mappings.some((m) => m.file_id === "file-new"), true);
}

{
  const content = "# Maybe new";
  const db = makeDb();
  const res = await syncNotes(request([{ fileId: "file-partial", path: "Notes/partial.md", content }], [observation("file-partial", "Notes/partial.md", content)], false), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 0, "partial observations never auto-create");
  assert.equal(result.deferred, 1);
  assert.equal(db.notes.length, 0);
  assert.equal(db.reviews[0].classification, "deferred");
}

{
  const db = makeDb();
  const content = "# Sent without a fileId";
  const res = await syncNotes(request([{ path: "Notes/noid.md", content }], []), { DB: db });
  const result = await res.json();
  assert.equal(res.status, 200);
  assert.equal(result.created, 0, "a note without a fileId is not created");
  assert.equal(result.held, 1, "a note without a fileId is counted as held in the response");
  assert.equal(result.deferred, 0, "a note without a fileId is no longer folded into deferred");
  assert.equal(db.notes.length, 0);
  assert.equal(db.reviews.length, 0, "an unidentified note leaves no identity review row");
  assert.equal(db.holds.length, 1, "the arrival is recorded as a hold instead of being discarded");
  assert.equal(db.holds[0].path, "Notes/noid.md");
  assert.equal(db.holds[0].content_hash, hash(content));
  assert.equal(db.holds[0].reason, "missing_file_id");
  assert.equal(db.holds[0].occurrences, 1);

  const res2 = await syncNotes(request([{ path: "Notes/noid.md", content }], []), { DB: db });
  const result2 = await res2.json();
  assert.equal(result2.held, 1);
  assert.equal(db.holds.length, 1, "resending the same unidentified note updates the same hold row");
  assert.equal(db.holds[0].occurrences, 2, "resending increments the occurrence count");
  assert.equal(db.notes.length, 0);
}

{
  const content = "# Duplicate canonical UUID";
  const db = makeDb([
    note("Notes/one.md", "Notes/one.md", content, uuidA),
    note("Notes/two.md", "Notes/two.md", content, uuidA)
  ]);
  const res = await syncNotes(request([{ fileId: "file-one", path: "Notes/one.md", content }], [observation("file-one", "Notes/one.md", content)]), { DB: db });
  const result = await res.json();
  assert.ok(result.needsReview >= 1, "duplicate D1 sync_uuid ownership for an incoming candidate fails closed");
  assert.equal(db.mappings.length, 0);
  assert.equal(db.reviews[0].classification, "needs_review");
}

{
  const legacyId = uuidA;
  const content = `---\nid: "${legacyId}"\n---\n\n# Conflicting legacy ID`;
  const db = makeDb([note("Notes/known.md", "Notes/known.md", "# Known", uuidB)], [{ file_id: "file-known", sync_uuid: uuidB, note_id: "Notes/known.md", last_path: "Notes/known.md", created_at: now, updated_at: now }]);
  const res = await syncNotes(request([{ fileId: "file-known", path: "Notes/known.md", content }], [observation("file-known", "Notes/known.md", content)]), { DB: db });
  const result = await res.json();
  assert.equal(result.needsReview, 1, "a frontmatter UUID conflicting with notes.sync_uuid is never silently adopted");
  assert.equal(db.notes[0].content, "# Known", "conflicting content is not applied");
}


{
  const content = "# Potentially new while an earlier outbox operation is pending";
  const db = makeDb();
  db.jobs.push({ entity_id: "Notes/pending.md", path: "Notes/pending.md", status: "pending" });
  const res = await syncNotes(request([{ fileId: "file-pending", path: "Notes/pending.md", content }], [observation("file-pending", "Notes/pending.md", content)]), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 0, "a pending operation for the path defers creation");
  assert.equal(result.deferred, 1);
  assert.equal(db.reviews[0].classification, "deferred");
}

{
  const content = "# File shares a path with a tombstone";
  const db = makeDb();
  const observations = [observation("file-deleted", "Notes/reused.md", content, true), observation("file-live", "Notes/reused.md", content)];
  const res = await syncNotes(request([{ fileId: "file-live", path: "Notes/reused.md", content }], observations), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 0, "a tombstone at the same path blocks automatic creation");
  assert.equal(result.needsReview, 1);
  assert.equal(db.reviews[0].classification, "needs_review");
}



{
  const content = "# A note deleted from YAOS";
  const db = makeDb([note("Notes/deleted.md", "Notes/deleted.md", content)], [{
    file_id: "file-deleted", sync_uuid: uuidA, note_id: "Notes/deleted.md",
    last_path: "Notes/deleted.md", created_at: now, updated_at: now
  }]);
  const res = await syncNotes(request([], [observation("file-deleted", "Notes/deleted.md", content, true)]), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 0, "a YAOS tombstone never recreates a deleted file as a new note");
  assert.equal(db.notes.length, 1, "an inbound tombstone does not silently delete or rewrite the D1 source of truth");
  assert.equal(db.mappings.length, 1, "the stable identity mapping remains available for an explicit restore");
}

{
  const archivedContent = "# Archived D1 copy";
  const vaultContent = "# Restored from the authoritative vault";
  const db = makeDb([note("Notes/restored.md", "Notes/restored.md", archivedContent, uuidA, "2026-10-27T00:00:00.000Z")], [{
    file_id: "file-restored", sync_uuid: uuidA, note_id: "Notes/restored.md",
    last_path: "Notes/restored.md", created_at: now, updated_at: now
  }]);
  const res = await syncNotes(request([{ fileId: "file-restored", path: "Notes/restored.md", content: vaultContent }], [observation("file-restored", "Notes/restored.md", vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.updated, 1, "a vault pull restores an archived row at the same path");
  assert.equal(result.created, 0, "restore reuses the archived D1 row instead of creating a duplicate");
  assert.equal(db.notes[0].content, vaultContent, "the archived row is updated to the vault body");
  assert.equal(db.notes[0].deleted_at, null);
  assert.equal(db.notes[0].ai_allowed, 1, "a prior non-sensitive permission is restored from archive metadata");
  assert.equal(db.notes[0].review_state, "ready");
  assert.equal(db.revisions.length, 1, "the archived D1 body is retained as a revision before replacement");
  assert.equal(db.mappings.length, 1);
}

{
  const archivedContent = "# Archived row without an identity map";
  const vaultContent = "# Vault copy restores the archived path";
  const db = makeDb([note("Notes/restored-without-map.md", "Notes/restored-without-map.md", archivedContent, uuidB, "2026-10-27T00:00:00.000Z")]);
  const path = "Notes/restored-without-map.md";
  const res = await syncNotes(request([{ fileId: "file-restored-no-map", path, content: vaultContent }], [observation("file-restored-no-map", path, vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.updated, 1, "a same-path archived D1 row can be restored even when no identity mapping exists");
  assert.equal(db.notes[0].content, vaultContent);
  assert.equal(db.notes[0].deleted_at, null);
  assert.equal(db.mappings.length, 1, "restore establishes the identity mapping");
  assert.equal(db.revisions.length, 1, "the archived body is preserved before replacement");
}

{
  const d1Content = "# Keep the live D1 version";
  const vaultContent = "# Different, not owner-approved";
  const path = "Notes/Unapproved/live-note.md";
  const db = makeDb([note(path, path, d1Content, uuidA)], [{
    file_id: "file-live", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  const res = await syncNotes(request([{ fileId: "file-live", path, content: vaultContent }], [observation("file-live", path, vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.updated, 0, "vault pull does not overwrite a divergent live D1 note outside the owner-approved scope");
  assert.equal(result.needsReview, 1);
  assert.equal(db.notes[0].content, d1Content);
  assert.equal(db.reviews[0].reason, "vault_pull_live_content_conflict");
}

for (const path of [
  "Notes/電子工作/知識/16x2キャラクターLCDモジュール.md",
  "Notes/設定/ポリシー/情報の平坦化：思考速度の防衛.md",
  "Notes/設定/ポリシー/奏星のプロファイル.md",
  "Notes/設定/テーマ/グラフビュー配色定義.md",
  "Notes/Purge/経緯/Purge_リリース履歴.md"
]) {
  const d1Content = "# Old D1 content";
  const vaultContent = "# Owner-approved Obsidian content";
  const db = makeDb([note(path, path, d1Content, uuidA)], [{
    file_id: "file-approved", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  const res = await syncNotes(request([{ fileId: "file-approved", path, content: vaultContent }], [observation("file-approved", path, vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.updated, 1, "the exact owner-approved path may follow Obsidian: " + path);
  assert.equal(db.notes[0].content, vaultContent);
}
for (const path of [
  "Notes/設定/ポリシー/unapproved-new-note.md",
  "Notes/設定/テーマ/unapproved-new-note.md",
  "Notes/設定/other/unapproved-new-note.md",
  "Notes/Purge/経緯/unapproved-new-note.md",
  "Notes/Purge/経緯/Purge_別リリース履歴.md"
]) {
  const d1Content = "# Preserve live D1 content";
  const vaultContent = "# Differing vault content";
  const db = makeDb([note(path, path, d1Content, uuidA)], [{
    file_id: "file-prefix-conflict", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  const res = await syncNotes(request([{ fileId: "file-prefix-conflict", path, content: vaultContent }], [observation("file-prefix-conflict", path, vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.updated, 0, "directory membership alone is not owner approval to overwrite live D1 content");
  assert.equal(db.notes[0].content, d1Content);
  assert.equal(db.reviews[0].reason, "vault_pull_live_content_conflict");
}

{
  const content = "# Converged after a D1-side correction";
  const path = "Notes/Tasks/converged.md";
  const db = makeDb([note(path, path, content, uuidA)], [{
    file_id: "file-converged", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  db.reviews.push({ file_id: "file-converged", path, content_hash: hash(content), classification: "needs_review", reason: "vault_pull_live_content_conflict", first_seen_at: now, last_seen_at: now });
  const res = await syncNotes(request([], [observation("file-converged", path, content)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.resolvedReviews, 1, "a live-content conflict that converged from the D1 side resolves itself on the next complete pull");
  assert.equal(db.reviews.length, 0, "the resolved review row is dropped");
  assert.equal(db.notes[0].content, content, "self-resolution never rewrites the note");
  const again = await syncNotes(request([], [observation("file-converged", path, content)], true, true), { DB: db });
  assert.equal((await again.json()).resolvedReviews, 0, "self-resolution is idempotent");
  assert.equal(db.reviews.length, 0);
}

{
  const d1Content = "# D1 still differs";
  const vaultContent = "# Vault version";
  const path = "Notes/Tasks/still-divergent.md";
  const db = makeDb([note(path, path, d1Content, uuidA)], [{
    file_id: "file-divergent", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  db.reviews.push({ file_id: "file-divergent", path, content_hash: hash(vaultContent), classification: "needs_review", reason: "vault_pull_live_content_conflict", first_seen_at: now, last_seen_at: now });
  const res = await syncNotes(request([], [observation("file-divergent", path, vaultContent)], true, true), { DB: db });
  assert.equal((await res.json()).resolvedReviews, 0, "a note whose content still differs keeps its review row");
  assert.equal(db.reviews.length, 1);
}

{
  const content = "# Identity mapping recovered";
  const path = "Notes/Tasks/identity-row.md";
  const seed = ({ mappingCount = 1, noteDeleted = false, notePath = path, mappingPath = path, mappingNoteId = path, mappingUuid = uuidA, observationPath = path, observedContent = content, pending = false } = {}) => {
    const db = makeDb([note(path, notePath, content, uuidA, noteDeleted ? now : null)], Array.from({ length: mappingCount }, (_, index) => ({
      file_id: "file-identity-row", sync_uuid: mappingUuid, note_id: mappingNoteId, last_path: mappingPath, created_at: now, updated_at: now,
      ...(index ? { duplicate: index } : {})
    })));
    db.reviews.push({ file_id: "file-identity-row", path: "Notes/Inbox/old-location.md", content_hash: "historical-hash", classification: "needs_review", reason: "sync_identity_mapping_conflict", first_seen_at: now, last_seen_at: now });
    if (pending) db.jobs.push({ entity_id: path, status: "processing" });
    return { db, observations: [observation("file-identity-row", observationPath, observedContent)] };
  };
  const healthy = seed();
  const healthyRes = await syncNotes(request([], healthy.observations, true, true), { DB: healthy.db });
  assert.equal((await healthyRes.json()).resolvedReviews, 1, "a current, unique mapping with matching live note, path, hash, and no pending job resolves the row even when its historical path/hash are stale");
  assert.equal(healthy.db.reviews.length, 0);

  const cases = [
    ["zero mappings", { mappingCount: 0 }],
    ["duplicate mappings", { mappingCount: 2 }],
    ["deleted note", { noteDeleted: true }],
    ["note path mismatch", { notePath: "Notes/Tasks/other.md" }],
    ["mapping last_path mismatch", { mappingPath: "Notes/Tasks/other.md" }],
    ["mapping note_id mismatch", { mappingNoteId: "Notes/Tasks/other.md" }],
    ["mapping sync_uuid mismatch", { mappingUuid: uuidB }],
    ["observation path mismatch", { observationPath: "Notes/Tasks/other.md" }],
    ["content hash mismatch", { observedContent: "# Different Vault content" }],
    ["pending outbox", { pending: true }]
  ];
  for (const [label, options] of cases) {
    const test = seed(options);
    const response = await syncNotes(request([], test.observations, true, true), { DB: test.db });
    const result = await response.json();
    if (label === "deleted note") {
      assert.equal(result.resolvedReviews, 1, "a mapping-conflict review for an archived D1 note is retired");
      assert.equal(test.db.reviews.length, 0, "the archived note's stale review is removed");
      assert.equal(test.db.mappings.length, 0, "the archived note's stale identity mapping is removed");
    } else {
      assert.equal(result.resolvedReviews, 0, label + " must retain the mapping-conflict review");
      assert.equal(test.db.reviews.length, 1, label + " must not delete the review row");
    }
  }

  const partial = seed();
  const partialRes = await syncNotes(request([], partial.observations, false, true), { DB: partial.db });
  assert.equal((await partialRes.json()).resolvedReviews, 0, "incomplete observations never resolve mapping reviews");
  assert.equal(partial.db.reviews.length, 1);
  const nonPull = seed();
  const nonPullRes = await syncNotes(request([], nonPull.observations, true, false), { DB: nonPull.db });
  assert.equal((await nonPullRes.json()).resolvedReviews, 0, "non-pull sync never resolves mapping reviews");
  assert.equal(nonPull.db.reviews.length, 1);
}

{
  const content = "# Converged but delivery in flight";
  const path = "Notes/Tasks/in-flight.md";
  const db = makeDb([note(path, path, content, uuidA)], [{
    file_id: "file-in-flight", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  db.reviews.push({ file_id: "file-in-flight", path, content_hash: hash(content), classification: "needs_review", reason: "vault_pull_live_content_conflict", first_seen_at: now, last_seen_at: now });
  db.jobs.push({ entity_id: path, path, status: "pending" });
  const res = await syncNotes(request([], [observation("file-in-flight", path, content)], true, true), { DB: db });
  assert.equal((await res.json()).resolvedReviews, 0, "a pending outbox operation keeps the review row until delivery settles");
  assert.equal(db.reviews.length, 1);
}

{
  const content = "# Converged";
  const path = "Notes/Tasks/guards.md";
  const seed = () => {
    const db = makeDb([note(path, path, content, uuidA)], [{
      file_id: "file-guards", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
    }]);
    db.reviews.push({ file_id: "file-guards", path, content_hash: hash(content), classification: "needs_review", reason: "vault_pull_live_content_conflict", first_seen_at: now, last_seen_at: now });
    return db;
  };
  const partial = seed();
  const partialRes = await syncNotes(request([], [observation("file-guards", path, content)], false, true), { DB: partial });
  assert.equal((await partialRes.json()).resolvedReviews, 0, "a partial observation never resolves review rows");
  assert.equal(partial.reviews.length, 1);
  const plainSync = seed();
  const plainRes = await syncNotes(request([], [observation("file-guards", path, content)], true, false), { DB: plainSync });
  assert.equal((await plainRes.json()).resolvedReviews, 0, "a non-pull sync never resolves review rows");
  assert.equal(plainSync.reviews.length, 1);
  const tombstoned = seed();
  const tombstoneRes = await syncNotes(request([], [observation("file-guards", path, content, true)], true, true), { DB: tombstoned });
  assert.equal((await tombstoneRes.json()).resolvedReviews, 1, "a tombstoned Vault entry retires its stale live-content review");
  assert.equal(tombstoned.reviews.length, 0);
}

{
  const content = "# Pull candidate";
  const unrelated = Array.from({ length: 600 }, (_, i) => observation("unchanged-" + i, "Notes/unchanged-" + i + ".md", "# unchanged"));
  const observations = [observation("candidate", "Notes/candidate.md", content), ...unrelated];
  const db = makeDb();
  const res = await syncNotes(request([{ fileId: "candidate", path: "Notes/candidate.md", content }], observations), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 1);
  assert.ok(Object.values(db.stats).reduce((sum, count) => sum + count, 0) < 20,
    "600 unrelated vault observations must not fan out into hundreds of D1 queries/writes");
}

{
  const oldPath = "Notes/私について/石田について.md";
  const newPath = "Notes/私について/私について.md";
  const fileId = "D-StnCzgUF3w5Zdl";
  const syncUuid = "5bd3f3ba-818d-4a4d-ac95-074ea2a9fe28";
  const observedAt = "2026-10-31T14:31:10Z";
  const vaultContent = "# 石田について\n\nVault 側に残っていた本文。\n";
  const priorD1Revision = "# 石田について\n\nD1 の直近 revision は Vault の観測本文と一致しない。\n";
  const latestContent = vaultContent + "\n## 天気と月のお知らせ\n\nAPI correction で追加した本文。\n";
  const db = makeDb(
    [note(oldPath, oldPath, latestContent, syncUuid)],
    [{ file_id: fileId, sync_uuid: syncUuid, note_id: oldPath, last_path: newPath, created_at: observedAt, updated_at: observedAt }]
  );
  db.revisions.push({ note_id: oldPath, content: priorD1Revision, content_hash: hash(priorD1Revision), saved_at: observedAt });
  db.reviews.push({
    file_id: fileId, path: newPath, content_hash: hash(vaultContent), classification: "needs_review",
    reason: "vault_pull_live_content_conflict", first_seen_at: observedAt, last_seen_at: observedAt
  });
  db.jobs.push({
    job_id: 425, entity_type: "notes", entity_id: oldPath, operation: "upsert", status: "dead",
    payload_json: JSON.stringify({
      id: oldPath, path: oldPath, content: latestContent, contentHash: hash(latestContent), syncUuid,
      expectedPreviousContent: priorD1Revision
    }),
    last_error: "Error: vault_content_conflict"
  });
  const response = await syncNotes(request(
    [{ fileId, path: newPath, content: vaultContent }],
    [observation(fileId, newPath, vaultContent)],
    true,
    true
  ), { DB: db });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.reconciledRenames, 1, "the observed rename converges even when the latest D1 revision is not the Vault baseline");
  assert.equal(result.reconciledConflicts, 1);
  assert.equal(result.resolvedReviews, 1);
  assert.equal(db.notes[0].path, newPath);
  assert.equal(db.notes[0].content, latestContent, "the latest D1 correction body remains authoritative");
  assert.equal(db.notes[0].sync_uuid, syncUuid);
  assert.equal(db.mappings[0].last_path, newPath);
  assert.equal(db.mappings[0].sync_uuid, syncUuid);
  assert.equal(db.reviews.length, 0);
  assert.ok(db.revisions.some((revision) => revision.content === vaultContent && revision.path === newPath),
    "the exact Vault body is preserved as a revision before it is replaced");
  const pending = db.jobs.find((job) => job.status === "pending");
  assert.ok(pending, "a fresh upsert is queued");
  const payload = JSON.parse(pending.payload_json);
  assert.equal(payload.path, newPath);
  assert.equal(payload.content, latestContent);
  assert.equal(payload.contentHash, hash(latestContent));
  assert.equal(payload.syncUuid, syncUuid);
  assert.equal(payload.expectedPreviousContent, vaultContent, "YAOS compares against the exact body observed by this pull");
  assert.equal(db.jobs.find((job) => job.job_id === 425).status, "dead", "the original dead-letter evidence is preserved");
}

{
  const cases = [
    { path: "Notes/改善/同期の状態を1か所で確認できるようにする.md", fileId: "JnrAMr1Q0Uqyy6co", syncUuid: "6c4e4eb5-d1da-424e-b8a6-9acc6a9144e8", jobId: 422 },
    { path: "Notes/改善/修理の手順を共通化する.md", fileId: "kJptFF07erhMalFA", syncUuid: "20f10493-b0df-45c3-8aae-4b8605cfbb2e", jobId: 421 },
    { path: "Notes/改善/作った直後のノートも移動できるようにする.md", fileId: "jKt9Ct-s6jKnXph2", syncUuid: "6ea917bc-953a-464d-842f-81302727eaf9", jobId: 423 },
  ];
  const db = makeDb();
  const inputs = [];
  const observations = [];
  const expected = [];
  for (const item of cases) {
    const vaultContent = "# " + item.path.split("/").at(-1) + "\n\nVault に残っていた旧本文。\n";
    const priorRevision = "# " + item.path.split("/").at(-1) + "\n\nD1 の直近 revision。\n";
    const latestContent = vaultContent + "\nD1 側の最新追記。\n";
    const observedAt = "2026-10-31T15:00:23.677Z";
    db.notes.push(note(item.path, item.path, latestContent, item.syncUuid));
    db.mappings.push({ file_id: item.fileId, sync_uuid: item.syncUuid, note_id: item.path, last_path: item.path, created_at: observedAt, updated_at: observedAt });
    db.revisions.push({ note_id: item.path, content: priorRevision, content_hash: hash(priorRevision), saved_at: observedAt });
    db.reviews.push({ file_id: item.fileId, path: item.path, content_hash: hash(vaultContent), classification: "needs_review", reason: "vault_pull_live_content_conflict", first_seen_at: observedAt, last_seen_at: observedAt });
    db.jobs.push({ job_id: item.jobId, entity_type: "notes", entity_id: item.path, operation: "upsert", status: "dead", payload_json: JSON.stringify({ id: item.path, path: item.path, content: latestContent, contentHash: hash(latestContent), syncUuid: item.syncUuid }), last_error: "Error: vault_content_conflict" });
    inputs.push({ fileId: item.fileId, path: item.path, content: vaultContent });
    observations.push(observation(item.fileId, item.path, vaultContent));
    expected.push({ ...item, latestContent, vaultContent });
  }
  const response = await syncNotes(request(inputs, observations, true, true), { DB: db });
  const result = await response.json();
  assert.equal(result.reconciledConflicts, 3, "all three improvement conflicts converge in one pull");
  assert.equal(result.reconciledRenames, 0, "same-path conflicts are not counted as renames");
  assert.equal(result.resolvedReviews, 3);
  assert.equal(db.reviews.length, 0);
  for (const item of expected) {
    const pending = db.jobs.find((job) => job.entity_id === item.path && job.status === "pending");
    assert.ok(pending, "a latest-body upsert is queued for " + item.path);
    const payload = JSON.parse(pending.payload_json);
    assert.equal(payload.content, item.latestContent);
    assert.equal(payload.expectedPreviousContent, item.vaultContent);
    const current = db.notes.find((n) => n.id === item.path);
    assert.equal(current.content, item.latestContent);
    assert.ok(db.revisions.some((revision) => revision.note_id === item.path && revision.content === item.vaultContent),
      "the displaced Vault body remains recoverable for " + item.path);
  }
}

{
  // Production shape (Notes/アル丸スマッシュ/参考/setup-guide.md): the D1 body
  // carries CRLF on most lines with LF mixed in, while the Vault copy is LF
  // throughout. Only the line endings differ, so a vault pull must not record
  // a live-content conflict and must not rewrite the stored D1 body.
  const path = "Notes/アル丸スマッシュ/参考/setup-guide.md";
  const d1Content = "# setup-guide\r\n\r\n## 手順\n1. one\r\n2. two\r\n3. three\n";
  const vaultContent = "# setup-guide\n\n## 手順\n1. one\n2. two\n3. three\n";
  assert.notEqual(hash(d1Content), hash(vaultContent), "the fixture bodies must differ as raw bytes");
  const db = makeDb([note(path, path, d1Content, uuidA)], [{
    file_id: "file-line-endings", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  const res = await syncNotes(request([{ fileId: "file-line-endings", path, content: vaultContent }], [observation("file-line-endings", path, vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.needsReview, 0, "a line-ending-only difference is not a live-content conflict");
  assert.equal(db.reviews.length, 0);
  assert.equal(db.notes[0].content, d1Content, "the stored D1 body keeps its original line endings");
  assert.equal(db.notes[0].content_hash, hash(d1Content));
  assert.equal(db.revisions.length, 0, "no revision is written for a comparison-only normalization");
}

{
  // Mixtures on both sides, in different patterns: neither uniform CRLF nor
  // uniform LF conversion of one body equals the other body, yet line by line
  // they are the same text.
  const path = "Notes/混在/mixed.md";
  const d1Content = "# Guide\n\nfirst\r\nsecond\r\nthird\n";
  const vaultContent = "# Guide\r\n\r\nfirst\nsecond\nthird\r\n";
  assert.notEqual(hash(d1Content), hash(vaultContent));
  assert.notEqual(hash(d1Content.replace(/\r\n|\r|\n/g, "\n")), hash(vaultContent), "uniform normalization of D1 does not reproduce the Vault mixture");
  const db = makeDb([note(path, path, d1Content, uuidA)], [{
    file_id: "file-mixed-endings", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  const res = await syncNotes(request([{ fileId: "file-mixed-endings", path, content: vaultContent }], [observation("file-mixed-endings", path, vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.needsReview, 0, "mixed line endings on both sides still compare equal line by line");
  assert.equal(db.reviews.length, 0);
  assert.equal(db.notes[0].content, d1Content, "the stored D1 body is not rewritten");
}

{
  // The stale-review sweep reaches the same equivalence through hashes alone
  // when the file is not a candidate in this pull: the D1 body normalized to
  // uniform LF hashes to the observed Vault hash.
  const path = "Notes/原ゼミマイコンカー/経緯/2026-07-17_設計アシスタントはAUTODESK_ASSISTANTから別アカウントClaudeへ変更.md";
  const d1Content = "# 変更のお知らせ\r\n\r\n本文は CRLF 混じり。\r\n次の行。\n";
  const vaultContent = "# 変更のお知らせ\n\n本文は CRLF 混じり。\n次の行。\n";
  const db = makeDb([note(path, path, d1Content, uuidA)], [{
    file_id: "file-stale-endings", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  db.reviews.push({ file_id: "file-stale-endings", path, content_hash: hash(vaultContent), classification: "needs_review", reason: "vault_pull_live_content_conflict", first_seen_at: now, last_seen_at: now });
  const res = await syncNotes(request([], [observation("file-stale-endings", path, vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.resolvedReviews, 1, "a stale live-content review resolves when only line endings differ");
  assert.equal(db.reviews.length, 0);
  assert.equal(db.notes[0].content, d1Content, "self-resolution never rewrites the note body");
}

{
  // The mapping-conflict sweep applies the same line-ending equivalence.
  const path = "Notes/Tasks/mapping-endings.md";
  const d1Content = "# Mapping\r\n\r\nCRLF body\r\n";
  const vaultContent = "# Mapping\n\nCRLF body\n";
  const db = makeDb([note(path, path, d1Content, uuidA)], [{
    file_id: "file-mapping-endings", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  db.reviews.push({ file_id: "file-mapping-endings", path: "Notes/Inbox/old-location.md", content_hash: "historical-hash", classification: "needs_review", reason: "sync_identity_mapping_conflict", first_seen_at: now, last_seen_at: now });
  const res = await syncNotes(request([], [observation("file-mapping-endings", path, vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.resolvedReviews, 1, "a mapping review resolves when the live note matches modulo line endings");
  assert.equal(db.reviews.length, 0);
  assert.equal(db.notes[0].content, d1Content);
}

{
  // Production shape (classification C): a live-content review row hangs on
  // an archived D1 row. Its last_seen stopped on 2026-11-06 because nothing
  // re-records it, and every other resolution path requires a live row, so a
  // complete pull drops it as an orphan. The note itself stays archived.
  const path = "Notes/原ゼミマイコンカー/経緯/原ゼミマイコンカー 設計メモ (YAOS conflict - disk from device-mv9dhgcw 2026-10-15T17-21-55Z).md";
  const d1Content = "# 設計メモ\n\nアーカイブ済みの D1 本文。\n";
  const seed = () => {
    const db = makeDb([note(path, path, d1Content, uuidA, "2026-11-06T00:00:00.000Z")], [{
      file_id: "file-orphan", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
    }]);
    db.reviews.push({ file_id: "file-orphan", path, content_hash: hash(d1Content), classification: "needs_review", reason: "vault_pull_live_content_conflict", first_seen_at: "2026-11-04T15:00:24.836Z", last_seen_at: "2026-11-06T17:00:24.141Z" });
    return db;
  };
  const db = seed();
  const res = await syncNotes(request([], [observation("file-orphan", path, d1Content)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.resolvedReviews, 1, "an orphaned review on an archived row is dropped on a complete pull");
  assert.equal(db.reviews.length, 0);
  assert.ok(db.notes[0].deleted_at, "the archived note is not restored by the orphan sweep");

  const partial = seed();
  const partialRes = await syncNotes(request([], [observation("file-orphan", path, d1Content)], false, true), { DB: partial });
  assert.equal((await partialRes.json()).resolvedReviews, 0, "an incomplete observation never sweeps orphan reviews");
  assert.equal(partial.reviews.length, 1);
  const nonPull = seed();
  const nonPullRes = await syncNotes(request([], [observation("file-orphan", path, d1Content)], true, false), { DB: nonPull });
  assert.equal((await nonPullRes.json()).resolvedReviews, 0, "a non-pull sync never sweeps orphan reviews");
  assert.equal(nonPull.reviews.length, 1);
}

{
  // Production-observed UnityTodo tombstones (2026-10-29): old Inbox mapping
  // rows can survive after D1 soft deletion. A complete pull retires both
  // rows and their mapping-conflict reviews, including tombstoned Vault IDs.
  const path1 = "Notes/Inbox/UnityTodo1.md";
  const path2 = "Notes/Inbox/UnityTodo2.md";
  const uuid1 = "08393bf5-de1f-4b2d-8d28-a9bfc182015d";
  const uuid2 = "c3cd0530-5bb5-4619-a0b5-efe9a2a69";
  const db = makeDb([
    note(path1, path1, "# UnityTodo1", uuid1, "2026-10-29T14:20:52.381Z"),
    note(path2, path2, "# UnityTodo2", uuid2, "2026-10-29T14:20:55.039Z")
  ], [
    { file_id: "zc2KzGojn9XJEwTn", sync_uuid: uuid1, note_id: path1, last_path: path1, created_at: now, updated_at: now },
    { file_id: "ubfGrlbqkLveDoFW", sync_uuid: uuid2, note_id: path2, last_path: path2, created_at: now, updated_at: now }
  ]);
  db.reviews.push(
    { file_id: "zc2KzGojn9XJEwTn", path: path1, content_hash: "historical-hash-1", classification: "needs_review", reason: "sync_identity_mapping_conflict", first_seen_at: "2026-11-07T00:00:00.000Z", last_seen_at: "2026-11-08T19:00:22.000Z" },
    { file_id: "ubfGrlbqkLveDoFW", path: path2, content_hash: "historical-hash-2", classification: "needs_review", reason: "sync_identity_mapping_conflict", first_seen_at: "2026-11-07T00:00:00.000Z", last_seen_at: "2026-11-08T19:00:22.000Z" }
  );
  const observations = [
    observation("zc2KzGojn9XJEwTn", path1, "", true),
    observation("ubfGrlbqkLveDoFW", path2, "", true)
  ];
  const res = await syncNotes(request([], observations, true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.resolvedReviews, 2, "both production-shaped UnityTodo mapping reviews are retired");
  assert.equal(db.reviews.length, 0);
  assert.equal(db.mappings.length, 0, "mappings belonging to archived UnityTodo notes are retired");
  assert.ok(db.notes.every((row) => row.deleted_at), "the sweep never restores either note");
}

{
  // Even without a remaining review row, a complete Vault tombstone retires
  // the mapping for an archived D1 note. A live Vault entry is not swept.
  const path = "Notes/Tasks/archived-without-review.md";
  const db = makeDb([note(path, path, "# archived", uuidA, "2026-11-07T00:00:00.000Z")], [{
    file_id: "file-archived-without-review", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  const res = await syncNotes(request([], [observation("file-archived-without-review", path, "", true)], true, true), { DB: db });
  assert.equal((await res.json()).resolvedReviews, 0, "no review count is reported when only a map is retired");
  assert.equal(db.mappings.length, 0, "an archived note's tombstoned Vault mapping is retired even without a review row");
}

{
  // Vault-side live-content reviews are stale when the same stable fileId is
  // observed at a different path or is explicitly tombstoned. Partial pulls
  // must not infer either transition.
  const oldPath = "Notes/Tasks/old-name.md";
  const newPath = "Notes/Tasks/new-name.md";
  const content = "# D1 note";
  const seed = () => {
    const db = makeDb([note(oldPath, newPath, content, uuidA)], [{
      file_id: "file-moved-review", sync_uuid: uuidA, note_id: oldPath, last_path: oldPath, created_at: now, updated_at: now
    }]);
    db.reviews.push({ file_id: "file-moved-review", path: oldPath, content_hash: "old-vault-hash", classification: "needs_review", reason: "vault_pull_live_content_conflict", first_seen_at: now, last_seen_at: "2026-11-08T19:00:22.000Z" });
    return db;
  };
  const movedWithNewConflict = seed();
  const changedVaultBody = "# changed Vault body";
  const reobserved = await syncNotes(request(
    [{ fileId: "file-moved-review", path: newPath, content: changedVaultBody }],
    [observation("file-moved-review", newPath, changedVaultBody)], true, true
  ), { DB: movedWithNewConflict });
  assert.equal((await reobserved.json()).resolvedReviews, 0, "a moved file whose new-path conflict is re-recorded is not swept");
  assert.equal(movedWithNewConflict.reviews.length, 1);
  assert.equal(movedWithNewConflict.reviews[0].path, newPath, "the surviving review follows the current Vault path");
  const moved = seed();
  const movedRes = await syncNotes(request([], [observation("file-moved-review", newPath, content)], true, true), { DB: moved });
  assert.equal((await movedRes.json()).resolvedReviews, 1, "a moved Vault entry retires its stale old-path review");
  assert.equal(moved.reviews.length, 0);
  const deleted = seed();
  const deletedRes = await syncNotes(request([], [observation("file-moved-review", oldPath, "", true)], true, true), { DB: deleted });
  assert.equal((await deletedRes.json()).resolvedReviews, 1, "a tombstoned Vault entry retires its live-content review");
  assert.equal(deleted.reviews.length, 0);
  const partial = seed();
  const partialRes = await syncNotes(request([], [observation("file-moved-review", oldPath, "", true)], false, true), { DB: partial });
  assert.equal((await partialRes.json()).resolvedReviews, 0, "an incomplete Vault observation retains the review");
  assert.equal(partial.reviews.length, 1);
}

{
  // A stale live-content review on a LIVE note whose body genuinely differs
  // is not an orphan: it survives both the stale sweep and the orphan sweep.
  const path = "Notes/Tasks/still-divergent-live.md";
  const d1Content = "# D1 body\n";
  const vaultContent = "# Vault body, genuinely different\n";
  const db = makeDb([note(path, path, d1Content, uuidA)], [{
    file_id: "file-live-divergent", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now
  }]);
  db.reviews.push({ file_id: "file-live-divergent", path, content_hash: hash(vaultContent), classification: "needs_review", reason: "vault_pull_live_content_conflict", first_seen_at: "2026-11-04T15:00:24.836Z", last_seen_at: "2026-11-06T17:00:24.141Z" });
  const res = await syncNotes(request([], [observation("file-live-divergent", path, vaultContent)], true, true), { DB: db });
  assert.equal((await res.json()).resolvedReviews, 0, "a genuinely divergent live note keeps its review row");
  assert.equal(db.reviews.length, 1);
}

{
  // Classification D protection: a mapping-conflict row for an archived note
  // whose identity map is contradictory is re-recorded by candidate
  // processing on every pull, so it must never be swept as an orphan.
  const path = "Notes/Inbox/UnityTodo1.md";
  const vaultContent = "# Unity TODO\n\nVault 側にだけ残る実ファイル。\n";
  const db = makeDb([note(path, path, "# Archived D1 body", uuidA, "2026-10-29T00:00:00.000Z")], [
    { file_id: "file-todo", sync_uuid: uuidA, note_id: path, last_path: path, created_at: now, updated_at: now },
    { file_id: "file-todo", sync_uuid: uuidB, note_id: "Notes/Inbox/UnityTodo2.md", last_path: "Notes/Inbox/UnityTodo2.md", created_at: now, updated_at: now }
  ]);
  db.reviews.push({ file_id: "file-todo", path, content_hash: hash(vaultContent), classification: "needs_review", reason: "sync_identity_mapping_conflict", first_seen_at: "2026-11-02T00:00:23.739Z", last_seen_at: "2026-11-02T00:00:23.739Z" });
  const res = await syncNotes(request([{ fileId: "file-todo", path, content: vaultContent }], [observation("file-todo", path, vaultContent)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.resolvedReviews, 0, "a re-recorded mapping conflict is never swept as an orphan");
  assert.equal(db.reviews.length, 1);
  assert.equal(db.reviews[0].reason, "sync_identity_mapping_conflict");
  assert.ok(db.notes[0].deleted_at, "the archived note is untouched");
}

{
  // Production shape (item B): a note created at Notes/改善/... was moved to
  // Notes/履歴/改善/... through the move API, keeping its original path as
  // its id. A pre-move copy of the file still sits at the old Vault path
  // under a different fileId with no mapping. Creating a note for it would
  // reuse the old path as the new note id, which the moved note still
  // holds, so the file must be classified by that fact instead of failing
  // creation and being mislabeled a mapping conflict.
  const oldPath = "Notes/改善/作った直後のノートも移動できるようにする.md";
  const newPath = "Notes/履歴/改善/作った直後のノートも移動できるようにする.md";
  const syncUuid = "6ea917bc-953a-464d-842f-81302727eaf9";
  const currentContent = "# 作った直後のノートも移動できるようにする\n\n移動後の最新本文。\n";
  const leftoverContent = "# 作った直後のノートも移動できるようにする\n\n移動直前の旧本文。\n";
  const seed = () => {
    const db = makeDb([note(oldPath, newPath, currentContent, syncUuid)], [{
      file_id: "jKt9Ct-s6jKnXph2", sync_uuid: syncUuid, note_id: oldPath, last_path: newPath, created_at: now, updated_at: now
    }]);
    return db;
  };
  const noRevision = seed();
  const noRevisionRes = await syncNotes(request(
    [{ fileId: "Le4-U7z1o7Suf5cE", path: oldPath, content: leftoverContent }],
    [observation("Le4-U7z1o7Suf5cE", oldPath, leftoverContent)], true, true
  ), { DB: noRevision });
  const noRevisionResult = await noRevisionRes.json();
  assert.equal(noRevisionResult.created, 0, "a leftover at a moved note's previous path is never created");
  assert.equal(noRevision.notes.length, 1, "no substitute note appears at the previous path");
  assert.equal(noRevision.notes[0].path, newPath, "the moved note itself is untouched");
  assert.equal(noRevision.notes[0].content, currentContent);
  assert.equal(noRevision.mappings.length, 1, "no mapping is registered for the leftover file");
  assert.equal(noRevision.reviews.length, 1);
  assert.equal(noRevision.reviews[0].file_id, "Le4-U7z1o7Suf5cE");
  assert.equal(noRevision.reviews[0].classification, "needs_review");
  assert.equal(noRevision.reviews[0].reason, "path_id_belongs_to_moved_note", "the review names the id collision instead of a mapping conflict");
  assert.equal(noRevision.reviews[0].content_hash, hash(leftoverContent));

  const withRevision = seed();
  withRevision.revisions.push({ note_id: oldPath, path: oldPath, title: "作った直後のノートも移動できるようにする", content: leftoverContent, content_hash: hash(leftoverContent), saved_at: now });
  const withRevisionRes = await syncNotes(request(
    [{ fileId: "Le4-U7z1o7Suf5cE", path: oldPath, content: leftoverContent }],
    [observation("Le4-U7z1o7Suf5cE", oldPath, leftoverContent)], true, true
  ), { DB: withRevision });
  const withRevisionResult = await withRevisionRes.json();
  assert.equal(withRevisionResult.created, 0, "a leftover matching a revision is still not created");
  assert.equal(withRevision.notes.length, 1);
  assert.equal(withRevision.mappings.length, 1);
  assert.equal(withRevision.reviews.length, 1);
  assert.equal(withRevision.reviews[0].reason, "path_id_belongs_to_moved_note_matching_revision", "a revision match is recorded as evidence the leftover is the moved note's old copy");
  assert.equal(withRevision.reviews[0].content_hash, hash(leftoverContent), "the review row carries the observed hash that matches the revision");
  assert.ok(withRevision.revisions.some((revision) => revision.note_id === oldPath && revision.content_hash === withRevision.reviews[0].content_hash),
    "the recorded hash resolves to a revision of the moved note");
}

{
  // Regression pin for the branch above: a genuinely new Vault file whose
  // path is not held as another note's id still auto-creates as before.
  const path = "Notes/Inbox/brand-new-direct-file.md";
  const content = "# Brand new\n\nWritten directly in the Vault.\n";
  const db = makeDb();
  const res = await syncNotes(request([{ fileId: "file-brand-new", path, content }], [observation("file-brand-new", path, content)]), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 1, "a new file with no id collision is still created");
  assert.equal(db.notes.length, 1);
  assert.equal(db.notes[0].id, path);
  assert.equal(db.mappings.length, 1);
  assert.equal(db.mappings[0].note_id, path);
  assert.equal(db.reviews.length, 0, "no review is recorded for a clean creation");
}

{
  // Item B general form (owner decision 2026-11-30): a brand-new Vault file
  // whose frontmatter id matches nothing anywhere — no note's sync_uuid, no
  // note ID, no other note's body — is registered instead of reviewed. The
  // note is created from the body with the id line removed, the frontmatter
  // id is never adopted as the sync_uuid, and one delivery job carrying the
  // stripped body (with the observed original as expectedPreviousContent) is
  // folded into the creation batch so the Vault file loses its id line under
  // the usual expected-content guard.
  const harmlessId = "123e4567-e89b-42d3-a456-4266141740ff";
  const original = `---\nid: ${harmlessId}\ntitle: Strip me\n---\n# Strip me\n\nbody\n`;
  const stripped = `---\ntitle: Strip me\n---\n# Strip me\n\nbody\n`;
  const db = makeDb();
  const res = await syncNotes(request([{ fileId: "file-strip", path: "Notes/strip.md", content: original }], [observation("file-strip", "Notes/strip.md", original)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 1, "a harmless frontmatter id no longer blocks registration");
  assert.equal(result.needsReview, 0);
  assert.equal(db.reviews.length, 0, "no identity review is recorded for a harmless frontmatter id");
  assert.equal(db.notes.length, 1);
  assert.equal(db.notes[0].content, stripped, "the note is created from the body with the id line removed");
  assert.equal(db.notes[0].content_hash, hash(stripped));
  assert.equal(readUuid(db.notes[0].content), null);
  assert.notEqual(db.notes[0].sync_uuid, harmlessId, "the frontmatter id is never adopted as the sync_uuid");
  assert.equal(db.mappings.length, 1);
  assert.equal(db.mappings[0].file_id, "file-strip");
  assert.equal(db.mappings[0].sync_uuid, db.notes[0].sync_uuid);
  assert.equal(db.jobs.length, 1, "exactly one strip delivery job is queued");
  assert.equal(db.jobs[0].entity_id, "Notes/strip.md");
  assert.equal(db.jobs[0].operation, "upsert");
  const payload = JSON.parse(db.jobs[0].payload_json);
  assert.equal(payload.content, stripped, "the delivery payload is the stripped body");
  assert.equal(payload.expectedPreviousContent, original, "the observed original guards the delivery");
  assert.equal(payload.contentHash, hash(stripped));
  assert.equal(payload.syncUuid, db.notes[0].sync_uuid);
}

{
  // Same registration when the frontmatter held only the id line: the
  // emptied frontmatter block is dropped entirely, matching the established
  // strip rule.
  const harmlessId = "123e4567-e89b-42d3-a456-4266141740dd";
  const original = `---\nid: "${harmlessId}"\n---\n\n# Only an id line\n`;
  const stripped = "# Only an id line\n";
  const db = makeDb();
  const res = await syncNotes(request([{ fileId: "file-only-id", path: "Notes/only-id.md", content: original }], [observation("file-only-id", "Notes/only-id.md", original)], true, true), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 1);
  assert.equal(db.notes[0].content, stripped, "a frontmatter block left empty by the removal is dropped");
  assert.equal(db.jobs.length, 1);
  const payload = JSON.parse(db.jobs[0].payload_json);
  assert.equal(payload.content, stripped);
  assert.equal(payload.expectedPreviousContent, original);
}

{
  // The delivery window: after registration the ledger holds the stripped
  // body while the Vault still holds the original. Re-pulling in that state
  // must not re-raise a content or frontmatter conflict and must not queue a
  // second job; the case follows the existing pending-operation handling.
  // Once the delivery lands, the stripped Vault body reads as unchanged.
  const harmlessId = "123e4567-e89b-42d3-a456-4266141740bb";
  const original = `---\nid: ${harmlessId}\n---\n# Window\n\nbody\n`;
  const stripped = "# Window\n\nbody\n";
  const db = makeDb();
  const registered = await syncNotes(request([{ fileId: "file-window", path: "Notes/window.md", content: original }], [observation("file-window", "Notes/window.md", original)], true, true), { DB: db });
  assert.equal((await registered.json()).created, 1);
  assert.equal(db.jobs.length, 1);

  for (const vaultPull of [true, false]) {
    const res = await syncNotes(request([{ fileId: "file-window", path: "Notes/window.md", content: original }], [observation("file-window", "Notes/window.md", original)], true, vaultPull), { DB: db });
    const result = await res.json();
    assert.equal(result.needsReview, 0, "no conflict review is re-raised while the strip delivery is pending");
    assert.equal(db.reviews.filter((r) => r.classification === "needs_review").length, 0);
    assert.equal(db.reviews.length, 1);
    assert.equal(db.reviews[0].classification, "deferred");
    assert.equal(db.reviews[0].reason, "outbox_operation_pending", "the window follows the existing pending-operation handling");
    assert.equal(db.jobs.length, 1, "the strip job is never duplicated");
    assert.equal(db.notes[0].content, stripped, "the ledger body is never overwritten with the id-carrying original");
  }

  db.jobs[0].status = "sent";
  const delivered = await syncNotes(request([{ fileId: "file-window", path: "Notes/window.md", content: stripped }], [observation("file-window", "Notes/window.md", stripped)], true, true), { DB: db });
  const deliveredResult = await delivered.json();
  assert.equal(deliveredResult.unchanged, 1, "after delivery the stripped Vault body matches the ledger");
  assert.equal(db.notes[0].content, stripped);
  assert.equal(db.reviews.length, 0, "the pending-operation row clears once the file imports cleanly");
  assert.equal(db.jobs.length, 1);
}

{
  // A frontmatter id that matches another note's sync_uuid is a real
  // identity claim and stays a review case, exactly as before.
  const db = makeDb([note("Notes/owner.md", "Notes/owner.md", "# Owner", uuidA)], [{ file_id: "file-owner", sync_uuid: uuidA, note_id: "Notes/owner.md", last_path: "Notes/owner.md", created_at: now, updated_at: now }]);
  const content = `---\nid: ${uuidA}\n---\n# Copied identity\n`;
  const res = await syncNotes(request([{ fileId: "file-copy", path: "Notes/copy.md", content }], [observation("file-copy", "Notes/copy.md", content)]), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 0, "a frontmatter id matching a sync_uuid is never registered");
  assert.equal(result.needsReview, 1);
  assert.equal(db.reviews[0].reason, "legacy_frontmatter_identity_candidate");
  assert.equal(db.notes.length, 1);
  assert.equal(db.jobs.length, 0);
}

{
  // A frontmatter id that matches another note's ID is likewise left to
  // review rather than stripped and registered.
  const ownerId = "123e4567-e89b-42d3-a456-4266141740ee";
  const db = makeDb([note(ownerId, "Notes/owner.md", "# Owner", uuidA)]);
  const content = `---\nid: ${ownerId}\n---\n# Claims another note's id\n`;
  const res = await syncNotes(request([{ fileId: "file-claim", path: "Notes/claim.md", content }], [observation("file-claim", "Notes/claim.md", content)]), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 0, "a frontmatter id matching a note ID is never registered");
  assert.equal(result.needsReview, 1);
  assert.equal(db.reviews[0].reason, "unmapped_legacy_frontmatter_id");
  assert.equal(db.notes.length, 1);
  assert.equal(db.jobs.length, 0);
}

{
  // Regression pin: a new file without any frontmatter id keeps the plain
  // creation path — stored verbatim and no delivery job is queued.
  const content = "# Plain new file\n\nno frontmatter id\n";
  const db = makeDb();
  const res = await syncNotes(request([{ fileId: "file-plain", path: "Notes/plain.md", content }], [observation("file-plain", "Notes/plain.md", content)]), { DB: db });
  const result = await res.json();
  assert.equal(result.created, 1);
  assert.equal(db.notes[0].content, content, "content without a frontmatter id is stored verbatim");
  assert.equal(db.jobs.length, 0, "no delivery job is queued for an ordinary creation");
  assert.equal(db.reviews.length, 0);
}

console.log("Sync identity separation tests passed: create, edit/revision, rename, copy/similar-content, delete tombstone, guarded archived restore, exact five-path Obsidian allowlist, live-D1 conflict refusal, live-content and identity-mapping review self-resolution, bounded candidate reconciliation, partial observation, pending operation, tombstone conflict, duplicate UUID, frontmatter conflict, line-ending equivalence, UnityTodo archived-mapping retirement, moved/deleted Vault review retirement, archived-row orphan review sweep, moved-note previous-path leftover classification, and harmless frontmatter-id strip registration with its delivery window.");
