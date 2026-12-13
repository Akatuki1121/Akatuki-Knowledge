import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// POST /api/notes (ノート新規作成) の契約: 作成専用で上書きしないこと、
// 同期と同じパス検証と認証情報検査を通ること、outbox 経由で Vault へ
// 伝播することが src/index.js から消えないように固定する。
const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");

for (const kept of [
  'if (request.method === "POST" && url.pathname === "/api/notes") { const response = await createNote(request, env); if (response.ok) ctx.waitUntil(drainSyncOutbox(env, 3)); return response; }',
  "async function createNote(request, env)",
  '__name(createNote, "createNote")',
  // 作成専用: 既存パス (削除済み含む) は 409 で拒否し、上書きしない。
  'return json({ error: "note already exists", id: path }, 409)',
  // 同期と同じパス検証と sync_uuid の決定方法を使う。
  "path.split(\"/\").includes(\"..\")",
  'await deterministicUuid("notes:" + path)',
  // 認証情報を含む本文は AI 送信をブロックして作成する。
  "inspectWholeContent(content, env).credentials",
  'credential ? "blocked_credentials" : "ready"',
  // sync と同じ INSERT 列で保存し、outbox の upsert で Vault へ伝播する。
  "INSERT INTO notes (id, path, sync_uuid, title, content, content_hash, source_modified_at, imported_at, updated_at, tags_json, ai_allowed, sensitivity, review_state)",
  'await enqueueSyncJob(env, "notes", path, "upsert")'
]) {
  assert.ok(source.includes(kept), `Note creation contract must remain wired: ${kept}`);
}

console.log("Note creation contract checks passed.");
