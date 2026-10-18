import { inspectAndRedact } from "./privacy.js";
import { HTML } from "./ui.js";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const MAX_BODY_BYTES = 256 * 1024;
const MAX_NOTES_PER_SYNC = 20;
const MAX_NOTE_CHARS = 100_000;
const MAX_SEARCH_RESULTS = 12;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/telegram/webhook" && request.method === "POST") {
      try { return await telegramWebhook(request, env); }
      catch (error) {
        console.error("telegram webhook failed", error instanceof Error ? error.message : "unknown error");
        return json({ error: "Webhook processing failed" }, 500);
      }
    }
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, service: "akatuki-knowledge", version: "0.1.0" });
    }

    if (url.pathname.startsWith("/api/")) {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
      try {
        if (request.method === "GET" && url.pathname === "/api/notes") return listNotes(url, env);
        if (request.method === "GET" && url.pathname.startsWith("/api/notes/") && url.pathname.endsWith("/related")) return listRelatedNotes(url, env);
        if (request.method === "GET" && url.pathname === "/api/telegram/history") return listTelegramHistory(url, env);
        if (request.method === "POST" && url.pathname.startsWith("/api/notes/") && url.pathname.endsWith("/ai-permission")) return setAiPermission(request, url, env);
        if (request.method === "DELETE" && url.pathname.startsWith("/api/notes/")) return deleteNote(url, env);
        if (request.method === "POST" && url.pathname.startsWith("/api/notes/") && url.pathname.endsWith("/correction")) return correctNote(request, url, env);
        if (request.method === "POST" && url.pathname === "/api/ai-preview") return previewAiRequest(request, env);
        if (request.method === "POST" && url.pathname === "/api/sync") return syncNotes(request, env);
        if (request.method === "GET" && url.pathname === "/api/search") return searchNotes(url, env);
        if (request.method === "POST" && url.pathname === "/api/ask") return askQuestion(request, env);
        if (request.method === "POST" && url.pathname === "/api/organize") return organizePending(env, 5);
        return json({ error: "Not found" }, 404);
      } catch (error) {
        console.error("request failed", error instanceof Error ? error.message : "unknown error");
        return json({ error: "Request failed. Check Worker logs for details." }, 500);
      }
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" } });
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(_event, env, ctx) {
    if (!env.GEMINI_API_KEY || !env.DB) return;
    ctx.waitUntil(organizePending(env, Number(env.ORGANIZE_PER_RUN || 2)));
  }
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function authorized(request, env) {
  const expected = env.API_TOKEN;
  if (!expected) return false;
  const provided = request.headers.get("authorization") || "";
  return provided.startsWith("Bearer ") && constantTimeEqual(provided.slice(7), expected);
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

async function telegramWebhook(request, env) {
  if (!env.TELEGRAM_WEBHOOK_SECRET || !env.TELEGRAM_ALLOWED_CHAT_ID || !env.DB) return json({ error: "Telegram webhook is not configured" }, 503);
  const suppliedSecret = request.headers.get("x-telegram-bot-api-secret-token") || "";
  if (!constantTimeEqual(suppliedSecret, env.TELEGRAM_WEBHOOK_SECRET)) return json({ error: "Unauthorized" }, 401);
  const update = await readJson(request);
  if (!Number.isSafeInteger(update.update_id)) return json({ error: "Invalid Telegram update" }, 400);
  const now = new Date().toISOString();
  const inserted = await env.DB.prepare("INSERT OR IGNORE INTO telegram_updates (update_id, received_at, result_code) VALUES (?, ?, 'processing')").bind(update.update_id, now).run();
  if (!inserted.meta?.changes) {
    const state = await env.DB.prepare("SELECT result_code, received_at FROM telegram_updates WHERE update_id = ?").bind(update.update_id).first();
    const staleBefore = new Date(Date.now() - 2 * 60_000).toISOString();
    const canRecover = state?.result_code === "retry" || (state?.result_code === "processing" && state.received_at < staleBefore);
    if (!canRecover) return json({ ok: true, duplicate: true });
    const claimed = await env.DB.prepare("UPDATE telegram_updates SET received_at = ?, result_code = 'processing' WHERE update_id = ? AND result_code = ? AND received_at = ?")
      .bind(now, update.update_id, state.result_code, state.received_at).run();
    if (!claimed.meta?.changes) return json({ ok: true, duplicate: true });
  }
  try {
    const message = update.message;
    const chatId = String(message?.chat?.id ?? "");
    if (chatId !== String(env.TELEGRAM_ALLOWED_CHAT_ID)) {
      await env.DB.prepare("UPDATE telegram_updates SET result_code = 'rejected_chat' WHERE update_id = ?").bind(update.update_id).run();
      return json({ ok: true });
    }
    if (typeof message?.text !== "string" || !Number.isSafeInteger(message.message_id)) {
      await env.DB.prepare("UPDATE telegram_updates SET result_code = 'ignored' WHERE update_id = ?").bind(update.update_id).run();
      return json({ ok: true });
    }
    const text = message.text.trim();
    const userMessageId = `${chatId}:${message.message_id}`;
    const inspectedHistory = inspectAndRedact(text, { blocklist: env.PRIVACY_BLOCKLIST || "" });
    await env.DB.prepare("INSERT OR IGNORE INTO telegram_messages (message_id, chat_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)")
      .bind(userMessageId, chatId, inspectedHistory.text, now).run();
    await env.DB.prepare("DELETE FROM telegram_messages WHERE chat_id = ? AND message_id NOT IN (SELECT message_id FROM telegram_messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT 40)")
      .bind(chatId, chatId).run();

    let reply;
    if (text === "/start" || text === "/help") {
      reply = "このチャットにテキストを送ると知識として保存し、AI整理を試します。メール・電話番号・郵便番号などは置換して送信し、認証情報らしい値を含むノートはAIへ送信しません。";
    } else if (text.startsWith("/")) {
      reply = "対応コマンドは /start と /help です。知識を保存するには通常のテキストを送ってください。";
    } else {
      reply = await storeTelegramNote(env, chatId, message.message_id, text, now);
    }
    await sendTelegramMessage(env, chatId, reply);
    const replyMessageId = `${chatId}:assistant:${update.update_id}`;
    await env.DB.prepare("INSERT OR IGNORE INTO telegram_messages (message_id, chat_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)")
      .bind(replyMessageId, chatId, reply, new Date().toISOString()).run();
    await env.DB.prepare("UPDATE telegram_updates SET result_code = 'processed' WHERE update_id = ?").bind(update.update_id).run();
    return json({ ok: true });
  } catch (error) {
    await env.DB.prepare("UPDATE telegram_updates SET result_code = 'retry' WHERE update_id = ?").bind(update.update_id).run();
    throw error;
  }
}

async function storeTelegramNote(env, chatId, messageId, content, now) {
  if (!content || content.length > MAX_NOTE_CHARS) return "テキストが空か、長すぎるため保存できませんでした。";
  const inspected = inspectWholeContent(content, env);
  const hasCredential = inspected.credentials;
  const state = hasCredential ? "blocked_credentials" : "ready";
  const title = content.split(/\r?\n/u, 1)[0].trim().slice(0, 120) || "Telegram note";
  const id = `tg:${chatId}:${messageId}`;
  const tags = JSON.stringify(extractTags(content));
  const contentHash = await sha256(content);
  await env.DB.prepare(`INSERT OR IGNORE INTO telegram_notes (id, chat_id, message_id, title, content, content_hash, imported_at, updated_at, tags_json, ai_allowed, sensitivity, review_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, chatId, String(messageId), title, content, contentHash, now, now, tags, hasCredential ? 0 : 1, hasCredential ? "credentials" : "unknown", state).run();
  if (hasCredential) return "ノートは保存しましたが、認証情報を検出したためAI整理をブロックしました。認証情報を削除して登録し直してください。";
  if (env.GEMINI_API_KEY) await organizePending(env, 1);
  return "ノートを保存しました。AI整理を試行し、失敗時は次回の定期再試行に登録しました。";
}

async function sendTelegramMessage(env, chatId, text) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text })
  });
  if (!response.ok) throw new Error(`Telegram sendMessage returned ${response.status}`);
}

async function readJson(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) throw new Error("Payload too large");
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new Error("Payload too large");
  return JSON.parse(text);
}

function stableId(path) {
  return path.normalize("NFC").replaceAll("\\", "/");
}

function titleFrom(path, supplied) {
  if (typeof supplied === "string" && supplied.trim()) return supplied.trim().slice(0, 300);
  const filename = path.split("/").pop() || path;
  return filename.replace(/\.md$/i, "").replace(/[_-]+/g, " ");
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function extractTags(content, supplied) {
  if (Array.isArray(supplied)) return [...new Set(supplied.filter((x) => typeof x === "string").map((x) => x.trim().replace(/^#/, "")).filter(Boolean))].slice(0, 50);
  const found = new Set();
  for (const match of content.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]{1,60})/gu)) found.add(match[1]);
  return [...found].slice(0, 50);
}

function inspectWholeContent(content, env) {
  const findings = new Set();
  const chunkSize = 19_000;
  const overlap = 1_000;
  for (let start = 0; start < content.length; start += chunkSize - overlap) {
    const inspected = inspectAndRedact(content.slice(start, start + chunkSize), { blocklist: env.PRIVACY_BLOCKLIST || "" });
    for (const finding of inspected.findings) findings.add(finding);
  }
  const list = [...findings];
  const credentials = list.includes("credentials");
  return { ok: !credentials, findings: list, credentials };
}

async function syncNotes(request, env) {
  const body = await readJson(request);
  if (!Array.isArray(body.notes) || body.notes.length > MAX_NOTES_PER_SYNC) {
    return json({ error: `notes must be an array of at most ${MAX_NOTES_PER_SYNC} items` }, 400);
  }
  const now = new Date().toISOString();
  let created = 0, updated = 0, unchanged = 0;
  for (const input of body.notes) {
    if (!input || typeof input.path !== "string" || !input.path.trim() || typeof input.content !== "string") continue;
    const path = stableId(input.path.trim());
    if (path.startsWith("/") || path.split("/").includes("..") || path.length > 1000 || !/\.md$/i.test(path)) continue;
    if (input.content.length > MAX_NOTE_CHARS) continue;
    const title = titleFrom(path, input.title);
    const content = input.content;
    const contentHash = await sha256(content);
    const previous = await env.DB.prepare("SELECT id, content_hash, title, content FROM notes WHERE path = ?").bind(path).first();
    const tags = JSON.stringify(extractTags(content, input.tags));
    if (previous && previous.content_hash === contentHash && previous.title === title) {
      await env.DB.prepare("UPDATE notes SET source_modified_at = ?, imported_at = ?, deleted_at = NULL WHERE path = ?")
        .bind(typeof input.modifiedAt === "string" ? input.modifiedAt.slice(0, 64) : null, now, path).run();
      unchanged++;
      continue;
    }
    const id = path;
    if (previous) {
      await env.DB.prepare("INSERT INTO note_revisions (note_id, path, title, content, content_hash, saved_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(previous.id, path, previous.title, previous.content, previous.content_hash, now).run();
      await env.DB.prepare(`UPDATE notes SET title = ?, content = ?, content_hash = ?, source_modified_at = ?, imported_at = ?, updated_at = ?, tags_json = ?, summary = NULL, ai_tags_json = '[]', related_json = '[]', organized_hash = NULL, organization_failures = 0, next_retry_at = NULL, review_state = 'ready', deleted_at = NULL WHERE path = ?`)
        .bind(title, content, contentHash, typeof input.modifiedAt === "string" ? input.modifiedAt.slice(0, 64) : null, now, now, tags, path).run();
      updated++;
    } else {
      await env.DB.prepare(`INSERT INTO notes (id, path, title, content, content_hash, source_modified_at, imported_at, updated_at, tags_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, path, title, content, contentHash, typeof input.modifiedAt === "string" ? input.modifiedAt.slice(0, 64) : null, now, now, tags).run();
      created++;
    }
  }
  return json({ ok: true, received: body.notes.length, created, updated, unchanged, note: "Sync never deletes notes. Removed files are retained until an explicit deletion workflow is implemented." });
}

async function listNotes(url, env) {
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 50)));
  const { results } = await env.DB.prepare(`SELECT id, path, title, tags_json, '[]' AS ai_tags_json, related_json, summary, source_modified_at, updated_at, ai_allowed, sensitivity, 'obsidian' AS source, review_state FROM notes WHERE deleted_at IS NULL UNION ALL SELECT id, NULL AS path, title, tags_json, ai_tags_json, related_json, summary, NULL AS source_modified_at, updated_at, ai_allowed, sensitivity, 'telegram' AS source, review_state FROM telegram_notes WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?`).bind(limit).all();
  return json({ notes: results.map(publicNote) });
}

function publicNote(note) {
  let tags = [];
  let aiTags = [];
  let relatedIds = [];
  try { tags = JSON.parse(note.tags_json || "[]"); } catch {}
  try { aiTags = JSON.parse(note.ai_tags_json || "[]"); } catch {}
  try { relatedIds = JSON.parse(note.related_json || "[]"); } catch {}
  return { id: note.id, path: note.path || null, source: note.source || "obsidian", reviewState: note.review_state || "ready", title: note.title, tags, aiTags, relatedIds, summary: note.summary || null, sourceModifiedAt: note.source_modified_at, updatedAt: note.updated_at, aiAllowed: note.ai_allowed === 1, sensitivity: note.sensitivity || "unknown" };
}

async function listRelatedNotes(url, env) {
  const id = noteIdFromRoute(url, "related");
  if (!id) return json({ error: "Invalid note route" }, 400);
  const { results } = await env.DB.prepare("SELECT target_note_id FROM note_relations WHERE source_note_id = ? ORDER BY score DESC LIMIT 8").bind(id).all();
  const notes = [];
  for (const relation of results) {
    const targetId = relation.target_note_id;
    const target = await env.DB.prepare("SELECT id, title, path, summary, updated_at, 'obsidian' AS source FROM notes WHERE id = ? AND deleted_at IS NULL UNION ALL SELECT id, title, NULL AS path, summary, updated_at, 'telegram' AS source FROM telegram_notes WHERE id = ? AND deleted_at IS NULL LIMIT 1").bind(targetId, targetId).first();
    if (target) notes.push(target);
  }
  return json({ id, related: notes });
}

async function listTelegramHistory(url, env) {
  const chatId = String(env.TELEGRAM_ALLOWED_CHAT_ID || "");
  if (!chatId) return json({ error: "Telegram is not configured" }, 503);
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 40)));
  const { results } = await env.DB.prepare("SELECT role, content, created_at FROM telegram_messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?").bind(chatId, limit).all();
  return json({ messages: results.reverse() });
}

function searchTerms(q) {
  const trimmed = q.trim().slice(0, 200);
  const terms = new Set();
  const spaced = trimmed.split(/[\s,，、。.!?！？:：;；()（）\[\]{}「」『』]+/u).filter((x) => x.length >= 2);
  const compact = trimmed.replace(/[\s,，、。.!?！？:：;；()（）\[\]{}「」『』]/gu, "");
  const chars = [...compact];
  // Space-separated terms are useful for English and explicitly tokenized queries.
  if (spaced.length > 1) {
    for (const term of spaced) terms.add(term.slice(0, 50));
    return [...terms].slice(0, 8);
  }
  // Japanese usually has no spaces. Sample n-grams across the whole question rather than
  // only indexing the beginning of a long sentence.
  if (chars.length <= 12) return chars.length >= 2 ? [compact] : [];
  const width = 3;
  const maxNgrams = 8;
  const maxStart = chars.length - width;
  const step = Math.max(1, Math.floor(maxStart / (maxNgrams - 1)));
  for (let i = 0; i <= maxStart && terms.size < maxNgrams; i += step) {
    terms.add(chars.slice(i, i + width).join(""));
  }
  return [...terms].slice(0, maxNgrams);
}

async function findRelevantNotes(q, env, limit = MAX_SEARCH_RESULTS) {
  const terms = searchTerms(q);
  if (!terms.length) return [];
  const conditions = terms.map(() => "(title LIKE ? OR COALESCE(path, '') LIKE ? OR content LIKE ? OR summary LIKE ?)").join(" OR ");
  const score = terms.map(() => "(CASE WHEN title LIKE ? OR COALESCE(path, '') LIKE ? THEN 5 WHEN summary LIKE ? THEN 3 WHEN content LIKE ? THEN 1 ELSE 0 END)").join(" + ");
  const bindings = [];
  // SQL placeholders appear in SELECT scoring expressions before WHERE conditions.
  for (const term of terms) bindings.push(`%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`);
  for (const term of terms) bindings.push(`%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`);
  const sql = `SELECT id, path, title, content, tags_json, ai_tags_json, related_json, summary, updated_at, ai_allowed, sensitivity, source, review_state, (${score}) AS relevance FROM (SELECT id, path, title, content, tags_json, '[]' AS ai_tags_json, related_json, summary, updated_at, ai_allowed, sensitivity, 'obsidian' AS source, review_state FROM notes WHERE deleted_at IS NULL UNION ALL SELECT id, NULL AS path, title, content, tags_json, ai_tags_json, related_json, summary, updated_at, ai_allowed, sensitivity, 'telegram' AS source, review_state FROM telegram_notes WHERE deleted_at IS NULL) WHERE (${conditions}) ORDER BY relevance DESC, updated_at DESC LIMIT ?`;
  const { results } = await env.DB.prepare(sql).bind(...bindings, limit).all();
  return results;
}

async function searchNotes(url, env) {
  const q = url.searchParams.get("q") || "";
  if (q.trim().length < 2) return json({ query: q, results: [] });
  const results = await findRelevantNotes(q, env, MAX_SEARCH_RESULTS);
  return json({ query: q, results: results.map((n) => ({ ...publicNote(n), excerpt: excerpt(n.content, q), relevance: n.relevance })) });
}

function excerpt(content, q, max = 600) {
  const clean = content.replace(/```[\s\S]*?```/g, "[code block]").replace(/\s+/g, " ").trim();
  const terms = searchTerms(q).sort((a, b) => b.length - a.length);
  const lower = clean.toLocaleLowerCase();
  let at = -1;
  for (const term of terms) { at = lower.indexOf(term.toLocaleLowerCase()); if (at >= 0) break; }
  const start = Math.max(0, (at < 0 ? 0 : at) - 180);
  return (start > 0 ? "…" : "") + clean.slice(start, start + max) + (start + max < clean.length ? "…" : "");
}

async function setAiPermission(request, url, env) {
  const match = url.pathname.match(/^\/api\/notes\/(.+)\/ai-permission$/);
  if (!match) return json({ error: "Invalid note route" }, 400);
  const id = decodeURIComponent(match[1]);
  const body = await readJson(request);
  if (typeof body.allowed !== "boolean") return json({ error: "allowed must be boolean" }, 400);
  const table = id.startsWith("tg:") ? "telegram_notes" : "notes";
  if (table === "telegram_notes" && body.allowed) {
    const note = await env.DB.prepare("SELECT review_state FROM telegram_notes WHERE id = ? AND deleted_at IS NULL").bind(id).first();
    if (note?.review_state === "blocked_credentials") return json({ error: "認証情報を含むTelegramノートは許可できません。", code: "credentials_blocked" }, 409);
  }
  const state = body.allowed ? "ready" : "blocked";
  const result = await env.DB.prepare(`UPDATE ${table} SET ai_allowed = ?, sensitivity = ?, review_state = ?, next_retry_at = NULL WHERE id = ? AND deleted_at IS NULL`)
    .bind(body.allowed ? 1 : 0, body.allowed ? "user-approved" : "blocked", state, id).run();
  if (!result.meta?.changes) return json({ error: "Note not found" }, 404);
  return json({ ok: true, id, aiAllowed: body.allowed });
}

function noteIdFromRoute(url, suffix = "") {
  const escapedSuffix = suffix ? `/${suffix}` : "";
  const match = url.pathname.match(new RegExp(`^/api/notes/(.+)${escapedSuffix}$`));
  return match ? decodeURIComponent(match[1]) : null;
}

async function locateNote(env, id) {
  const telegram = await env.DB.prepare("SELECT id FROM telegram_notes WHERE id = ? AND deleted_at IS NULL").bind(id).first();
  if (telegram) return "telegram_notes";
  const obsidian = await env.DB.prepare("SELECT id FROM notes WHERE id = ? AND deleted_at IS NULL").bind(id).first();
  return obsidian ? "notes" : null;
}

async function deleteNote(url, env) {
  const id = noteIdFromRoute(url);
  if (!id) return json({ error: "Invalid note route" }, 400);
  const table = await locateNote(env, id);
  if (!table) return json({ error: "Note not found" }, 404);
  const result = await env.DB.prepare(`UPDATE ${table} SET deleted_at = ?, ai_allowed = 0, review_state = 'deleted' WHERE id = ? AND deleted_at IS NULL`)
    .bind(new Date().toISOString(), id).run();
  await env.DB.prepare("DELETE FROM note_relations WHERE source_note_id = ? OR target_note_id = ?").bind(id, id).run();
  return json({ ok: true, id, deleted: Boolean(result.meta?.changes) });
}

async function correctNote(request, url, env) {
  const id = noteIdFromRoute(url, "correction");
  if (!id) return json({ error: "Invalid note route" }, 400);
  const body = await readJson(request);
  if (typeof body.content !== "string" || !body.content.trim() || body.content.length > MAX_NOTE_CHARS) return json({ error: "content must be a non-empty string within the note size limit" }, 400);
  const table = await locateNote(env, id);
  if (!table) return json({ error: "Note not found" }, 404);
  const old = await env.DB.prepare(`SELECT id, path, title, content, content_hash, ai_allowed, review_state FROM ${table} WHERE id = ? AND deleted_at IS NULL`).bind(id).first();
  const contentHash = await sha256(body.content);
  if (old.content_hash === contentHash) return json({ ok: true, unchanged: true, id });
  const now = new Date().toISOString();
  const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 300) : old.title;
  if (table === "notes") {
    await env.DB.prepare("INSERT INTO note_revisions (note_id, path, title, content, content_hash, saved_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, old.path, old.title, old.content, old.content_hash, now).run();
  } else {
    await env.DB.prepare("INSERT INTO telegram_note_revisions (note_id, title, content, content_hash, saved_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, old.title, old.content, old.content_hash, now).run();
  }
  const inspected = inspectWholeContent(body.content, env);
  const credential = inspected.credentials;
  let aiAllowed = old.ai_allowed;
  if (credential) aiAllowed = 0;
  else if (table === "telegram_notes" && old.review_state === "blocked_credentials") aiAllowed = 1;
  const reviewState = credential ? "blocked_credentials" : "ready";
  const tags = JSON.stringify(extractTags(body.content, table === "notes" ? undefined : []));
  if (aiAllowed === 0) {
    await env.DB.prepare(`UPDATE ${table} SET title = ?, content = ?, content_hash = ?, updated_at = ?, tags_json = ?, ai_tags_json = '[]', summary = NULL, related_json = '[]', organized_hash = NULL, ai_allowed = 0, sensitivity = COALESCE(?, sensitivity), review_state = ?, organization_failures = 0, next_retry_at = NULL WHERE id = ?`)
      .bind(title, body.content, contentHash, now, tags, credential ? "credentials" : null, reviewState, id).run();
  } else {
    await env.DB.prepare(`UPDATE ${table} SET title = ?, content = ?, content_hash = ?, updated_at = ?, tags_json = ?, ai_tags_json = '[]', summary = NULL, related_json = '[]', organized_hash = NULL, ai_allowed = ?, review_state = 'ready', organization_failures = 0, next_retry_at = NULL WHERE id = ?`)
      .bind(title, body.content, contentHash, now, tags, aiAllowed, id).run();
  }
  await env.DB.prepare("DELETE FROM note_relations WHERE source_note_id = ? OR target_note_id = ?").bind(id, id).run();
  return json({ ok: true, id, contentHash, reviewState, aiAllowed: Boolean(aiAllowed) });
}

async function buildAiPreview(body, env) {
  const question = typeof body.question === "string" ? body.question.trim().slice(0, 2000) : "";
  if (question.length < 2) return { error: "question must contain at least 2 characters", status: 400 };
  const inspectedQuestion = inspectAndRedact(question, { blocklist: env.PRIVACY_BLOCKLIST || "" });
  if (!inspectedQuestion.ok) return { error: "質問に実際の認証情報らしい値が含まれるため、AI送信を停止しました。認証情報を削除して再試行してください。", status: 422, findings: inspectedQuestion.findings };
  const matches = await findRelevantNotes(question, env, 8);
  if (!matches.length) return { preview: { sendable: false, reason: "no_sources", message: "関連するノートが見つかりませんでした。", findings: inspectedQuestion.findings, sources: [], payloadPreview: "" } };

  const sources = [];
  const findings = [...inspectedQuestion.findings];
  const blockedNotes = [];
  for (const note of matches) {
    const wholeNote = inspectWholeContent(note.content, env);
    findings.push(...wholeNote.findings);
    if (wholeNote.credentials) {
      blockedNotes.push({ id: note.id, title: note.title, reason: "credential_detected" });
      continue;
    }
    if (note.ai_allowed !== 1) {
      blockedNotes.push({ id: note.id, title: note.title, reason: "not_approved" });
      continue;
    }
    const rawExcerpt = excerpt(note.content, question, 1200);
    const inspected = inspectAndRedact(rawExcerpt, { blocklist: env.PRIVACY_BLOCKLIST || "" });
    findings.push(...inspected.findings);
    if (!inspected.ok) {
      blockedNotes.push({ id: note.id, title: note.title, reason: "credential_detected" });
      continue;
    }
    sources.push({ id: note.id, title: `NOTE_${sources.length + 1}`, safeText: inspected.text });
    if (sources.length >= 5) break;
  }
  if (!sources.length) return { preview: { sendable: false, reason: "no_approved_sources", message: "関連ノートがAI送信未許可か、認証情報が検出されたため送信できません。ノートの許可状態と認証情報を確認してください。", findings: [...new Set(findings)], blockedNotes, sources: [], payloadPreview: "" } };

  const prompt = [
    "あなたは個人用ナレッジベースの検索アシスタントです。以下の抜粋だけを根拠として、日本語で簡潔に回答してください。",
    "記載されていない事実は推測で補わず、不明と明示してください。回答では [1] のような参照番号を使ってください。",
    `質問:\n${inspectedQuestion.text}`,
    "参照メモ:",
    ...sources.map((source, i) => `[${i + 1}] ${source.title}\n${source.safeText}`)
  ].join("\n\n");
  return { preview: { sendable: true, findings: [...new Set(findings)], blockedNotes, sources: sources.map((s) => ({ id: s.id, title: s.title })), payloadPreview: prompt, confirmationToken: await sha256(prompt) }, prompt, sources };
}

async function previewAiRequest(request, env) {
  const body = await readJson(request);
  const built = await buildAiPreview(body, env);
  if (built.error) return json({ error: built.error, findings: built.findings || [] }, built.status);
  return json(built.preview);
}

async function askQuestion(request, env) {
  if (!env.GEMINI_API_KEY) return json({ error: "GEMINI_API_KEY is not configured. Search works without an AI key." }, 503);
  const body = await readJson(request);
  if (body.confirmSend !== true) return json({ error: "送信前プレビューを確認し、confirmSend: true を明示してください。", code: "confirmation_required" }, 428);
  const built = await buildAiPreview(body, env);
  if (built.error) return json({ error: built.error, findings: built.findings || [] }, built.status);
  if (!built.preview.sendable) return json({ error: built.preview.message || "安全確認を通過しませんでした。", preview: built.preview }, 422);
  if (typeof body.confirmationToken !== "string" || !constantTimeEqual(body.confirmationToken, built.preview.confirmationToken)) {
    return json({ error: "プレビュー後に送信内容が変わったか、確認トークンがありません。もう一度プレビューを確認してください。", code: "preview_mismatch" }, 409);
  }
  try {
    const answer = await callGemini(env, built.prompt, 1400);
    await writeAudit(env, "ask", built.sources.length, built.preview.findings, built.prompt.length, "success");
    return json({ answer, sources: built.sources.map((s) => ({ id: s.id, title: s.title })) });
  } catch (error) {
    await writeAudit(env, "ask", built.sources.length, built.preview.findings, 0, "failed");
    throw error;
  }
}

async function organizePending(env, requestedLimit = 2) {
  if (!env.GEMINI_API_KEY || !env.DB) return json({ error: "GEMINI_API_KEY is not configured" }, 503);
  const limit = Math.max(1, Math.min(5, Number(requestedLimit) || 2));
  const selectPending = (table) => env.DB.prepare(`SELECT id, title, content, content_hash, updated_at, sensitivity, '${table === "notes" ? "obsidian" : "telegram"}' AS source FROM ${table} WHERE deleted_at IS NULL AND ai_allowed = 1 AND review_state = 'ready' AND (next_retry_at IS NULL OR next_retry_at <= ?) AND (organized_hash IS NULL OR organized_hash != content_hash) ORDER BY updated_at ASC LIMIT ?`);
  const [obsidian, telegram] = await Promise.all([
    selectPending("notes").bind(new Date().toISOString(), limit).all(),
    selectPending("telegram_notes").bind(new Date().toISOString(), limit).all()
  ]);
  const results = [...obsidian.results, ...telegram.results].sort((a, b) => a.updated_at.localeCompare(b.updated_at)).slice(0, limit);
  let organized = 0, failed = 0, blocked = 0;
  for (const note of results) {
    const table = note.source === "telegram" ? "telegram_notes" : "notes";
    try {
      const inspected = inspectWholeContent(note.content, env);
      if (!inspected.ok) {
        blocked++;
        await env.DB.prepare(`UPDATE ${table} SET ai_allowed = 0, review_state = 'blocked_credentials', next_retry_at = NULL WHERE id = ? AND content_hash = ?`).bind(note.id, note.content_hash).run();
        await writeAudit(env, "organize", 1, inspected.findings, 0, "blocked");
        continue;
      }
      const excerptForAi = inspectAndRedact(excerpt(note.content, "", 12000), { blocklist: env.PRIVACY_BLOCKLIST || "" });
      if (!excerptForAi.ok) throw new Error("AI excerpt failed privacy inspection");
      const prompt = `次の個人メモの抜粋を整理してください。意味を変えず、事実を追加せず、JSONだけを返してください。\n形式: {"summary":"日本語で1〜3文の要約","tags":["短いタグ"],"related":["本文中に実際に出てくる重要語"]}\nタグ・relatedは各最大8個。タイトルやパスは送信しません。\n本文:\n${excerptForAi.text}`;
      const raw = await callGemini(env, prompt, 500);
      const parsed = parseJsonObject(raw);
      const summary = typeof parsed.summary === "string" ? parsed.summary.slice(0, 1500) : "";
      const tags = Array.isArray(parsed.tags) ? parsed.tags.filter((x) => typeof x === "string").slice(0, 8) : [];
      const relatedTerms = Array.isArray(parsed.related) ? parsed.related.filter((x) => typeof x === "string").map((x) => x.trim()).filter((x) => x.length >= 2).slice(0, 8) : [];
      const linkedIds = await linkRelatedNotes(env, note, relatedTerms);
      await env.DB.prepare(`UPDATE ${table} SET summary = ?, ai_tags_json = ?, related_json = ?, organized_hash = ?, organization_failures = 0, next_retry_at = NULL WHERE id = ? AND content_hash = ? AND ai_allowed = 1`)
        .bind(summary, JSON.stringify(tags), JSON.stringify(linkedIds), note.content_hash, note.id, note.content_hash).run();
      await writeAudit(env, "organize", 1, inspected.findings, prompt.length, "success");
      organized++;
    } catch (error) {
      console.error("organize failed", error instanceof Error ? error.message : "unknown error");
      const failedCount = await env.DB.prepare(`SELECT organization_failures FROM ${table} WHERE id = ?`).bind(note.id).first();
      const attempts = Math.min(10, Number(failedCount?.organization_failures || 0) + 1);
      const delayMinutes = Math.min(24 * 60, 15 * (2 ** (attempts - 1)));
      const nextRetryAt = new Date(Date.now() + delayMinutes * 60_000).toISOString();
      await env.DB.prepare(`UPDATE ${table} SET organization_failures = ?, next_retry_at = ?, review_state = 'ready' WHERE id = ? AND content_hash = ?`)
        .bind(attempts, nextRetryAt, note.id, note.content_hash).run();
      await writeAudit(env, "organize", 1, [], 0, "failed");
      failed++;
    }
  }
  return json({ ok: true, considered: results.length, organized, failed, blocked });
}

async function linkRelatedNotes(env, note, relatedTerms) {
  const ids = new Map();
  const terms = relatedTerms.slice(0, 4).map((term) => `%${term.replace(/[\\%_]/g, "\\$&")}%`);
  if (terms.length) {
    const conditions = terms.map(() => "(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')").join(" OR ");
    const bindings = terms.flatMap((term) => [term, term, term]);
    const [matches, telegramMatches] = await Promise.all([
      env.DB.prepare(`SELECT id, title, content FROM notes WHERE deleted_at IS NULL AND id != ? AND (${conditions}) ORDER BY updated_at DESC LIMIT 16`).bind(note.id, ...bindings).all(),
      env.DB.prepare(`SELECT id, title, content FROM telegram_notes WHERE deleted_at IS NULL AND id != ? AND (${conditions}) ORDER BY updated_at DESC LIMIT 16`).bind(note.id, ...bindings).all()
    ]);
    for (const match of [...matches.results, ...telegramMatches.results]) {
      const text = `${match.title}\n${match.content}`;
      const score = relatedTerms.slice(0, 4).filter((term) => text.toLocaleLowerCase().includes(term.toLocaleLowerCase())).length;
      if (score) ids.set(match.id, score);
    }
  }
  const related = [...ids.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  await env.DB.prepare("DELETE FROM note_relations WHERE source_note_id = ?").bind(note.id).run();
  const now = new Date().toISOString();
  for (const [targetId, score] of related) {
    await env.DB.prepare("INSERT INTO note_relations (source_note_id, target_note_id, score, created_at) VALUES (?, ?, ?, ?)").bind(note.id, targetId, score, now).run();
  }
  return related.map(([id]) => id);
}

async function writeAudit(env, action, noteCount, findings, sentChars, resultCode) {
  try {
    await env.DB.prepare("INSERT INTO ai_audit (created_at, action, note_count, finding_ids_json, risk, sent_chars, result_code) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(new Date().toISOString(), action, noteCount, JSON.stringify([...new Set(findings || [])]), (findings || []).some((x) => ["health", "credentials", "financial", "location"].includes(x)) ? "high" : (findings || []).length ? "redacted" : "low", sentChars, resultCode).run();
  } catch { /* Audit failure must not leak payloads; schema migration may not yet be applied. */ }
}

function parseJsonObject(raw) {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("AI response did not contain JSON");
  return JSON.parse(text.slice(start, end + 1));
}

async function callGemini(env, prompt, maxOutputTokens) {
  const model = env.GEMINI_MODEL || "gemini-3.6-flash";
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2, maxOutputTokens } })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || `Gemini API returned ${response.status}`;
    throw new Error(message.slice(0, 300));
  }
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
  if (!text) throw new Error("Gemini returned no text");
  return text;
}
