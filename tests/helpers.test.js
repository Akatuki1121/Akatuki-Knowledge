import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('worker exposes auth, sync, search, ask, and organization routes', async () => {
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  for (const marker of ['/api/sync', '/api/search', '/api/ask', '/api/organize', '/telegram/webhook', '/correction', 'note_revisions', 'note_relations']) {
    assert.ok(source.includes(marker), `missing ${marker}`);
  }
});

test('Telegram webhook requires its secret header before reading updates', async () => {
  const response = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'wrong', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 1 })
  }), { TELEGRAM_WEBHOOK_SECRET: 'correct', TELEGRAM_ALLOWED_CHAT_ID: '123', DB: {} });
  assert.equal(response.status, 401);
});

test('Telegram webhook skips an update another request is currently processing', async () => {
  const db = { prepare() { return { bind() { return this; }, async run() { return { meta: { changes: 0 } }; }, async first() { return { result_code: 'processing', received_at: new Date().toISOString() }; } }; } };
  const response = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'correct', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 7 })
  }), { TELEGRAM_WEBHOOK_SECRET: 'correct', TELEGRAM_ALLOWED_CHAT_ID: '123', DB: db });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).duplicate, true);
});

test('Telegram sensitive notes do not require a confirmation phrase', async () => {
  const db = { prepare() { return { bind() { return this; }, async first() { return { review_state: 'ready' }; }, async run() { return { meta: { changes: 1 } }; } }; } };
  const response = await worker.fetch(new Request('https://example.test/api/notes/tg%3A123%3A4/ai-permission', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ allowed: true })
  }), { API_TOKEN: 'token', DB: db });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).aiAllowed, true);
});

test('ordinary Telegram messages receive an AI reply without becoming knowledge notes', async (t) => {
  const sqls = [];
  const db = { prepare(sql) { sqls.push(sql); return {
    bind() { return this; },
    async all() {
      if (sql.includes('FROM telegram_messages')) return { results: [{ role: 'user', content: 'こんにちは。', created_at: '2026-01-01' }] };
      return { results: [] };
    },
    async first() { return null; },
    async run() { return { meta: { changes: 1 } }; }
  }; } };
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'こんにちは！今日はどうしたの？' }] } }] }), { status: 200 });
    }
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 101, message: { message_id: 9, chat: { id: 123 }, text: 'こんにちは。' } })
  }), { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: '123', TELEGRAM_BOT_TOKEN: 'bot-token', GEMINI_API_KEY: 'gemini-key', DB: db });
  assert.equal(response.status, 200);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /こんにちは！/);
  assert.ok(sent[0].contents[0].parts[0].text.includes('今回のメッセージ'));
  assert.equal(sqls.some((sql) => sql.includes('INSERT OR IGNORE INTO telegram_notes')), false);
});

test('natural conversation can capture durable user knowledge without a save command', async (t) => {
  const writes = [];
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async all() { return { results: [] }; },
    async first() { return null; },
    async run() { writes.push({ sql, params: this.params }); return { meta: { changes: 1 } }; }
  }; } };
  const originalFetch = globalThis.fetch;
  let telegramBody;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        reply: '了解。今後の相談で参照できるよう記録したよ。', source_ids: [],
        capture: { action: 'create', confidence: 0.97, target_id: null, title: '作業方針', content: '設計変更の前に既存の挙動を確認する。', kind: 'procedure', scope: 'general' },
        improvement: { category: 'none', proposal: '' }
      }) }] } }] }), { status: 200 });
    }
    telegramBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 105, message: { message_id: 13, chat: { id: 123 }, text: '設計変更の前に既存の挙動を確認するのが大事だね。' } })
  }), { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: '123', TELEGRAM_BOT_TOKEN: 'bot-token', GEMINI_API_KEY: 'gemini-key', DB: db });
  assert.equal(response.status, 200);
  const note = writes.find((item) => item.sql.includes('INSERT OR IGNORE INTO telegram_notes'));
  assert.ok(note);
  assert.equal(note.params.at(-2), 'procedure');
  assert.ok(writes.some((item) => item.sql.includes('INSERT INTO telegram_note_actions')));
  assert.match(telegramBody.text, /「作業方針」に記録したよ/);
});

test('Telegram note creation capability is explicit and false refusal is corrected after a successful save', async (t) => {
  const writes = [];
  const obsidianNote = { id: 'cloudflare-source.md', path: 'Notes/Cloudflare.md', title: 'Cloudflare Worker', content: 'Akatuki Knowledge runs on a Cloudflare Worker. Contact: 090-1234-5678.', content_hash: 'source-hash', ai_allowed: 0, knowledge_type: 'fact', knowledge_scope: 'project', source: 'obsidian', relevance: 2 };
  const credentialNote = { id: 'cloudflare-secret.md', path: 'Notes/CloudflareSecret.md', title: 'Cloudflare secret', content: 'Cloudflare API_KEY=sk-live-1234567890abcdefghijkl', content_hash: 'secret-hash', ai_allowed: 0, knowledge_type: 'fact', knowledge_scope: 'project', source: 'obsidian', relevance: 1 };
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async all() { return { results: sql.includes('relevance') ? [obsidianNote, credentialNote] : [] }; },
    async first() { return null; },
    async run() { writes.push({ sql, params: this.params }); return { meta: { changes: 1 } }; }
  }; } };
  const originalFetch = globalThis.fetch;
  let promptText = '';
  let telegramBody;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      promptText = JSON.parse(init.body).contents[0].parts[0].text;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        reply: '申し訳ありません。私には実際のシステム上でのフォルダ作成やノート作成を直接実行する機能はありません。',
        source_ids: [],
        capture: { action: 'create', confidence: 0.99, target_id: null, title: 'Akatuki Knowledge', content: 'YAOSとCloudflareの知識整理を行う。', kind: 'procedure', scope: 'project' },
        improvement: { category: 'none', proposal: '' }
      }) }] } }] }), { status: 200 });
    }
    telegramBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 109, message: { message_id: 19, chat: { id: 123 }, text: 'YAOSとCloudflareの知識をAkatuki Knowledgeに整理したい。フォルダとノートを作って。' } })
  }), { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: '123', TELEGRAM_BOT_TOKEN: 'bot-token', GEMINI_API_KEY: 'gemini-key', DB: db });
  assert.equal(response.status, 200);
  assert.ok(writes.some((item) => item.sql.includes('INSERT OR IGNORE INTO telegram_notes')));
  assert.match(promptText, /このWorkerが実際にTelegramノートをD1へ保存・追記します/u);
  assert.match(promptText, /ai_allowedは自動整理の許可だけ/u);
  assert.match(promptText, /Akatuki Knowledge runs on a Cloudflare Worker/u);
  assert.match(promptText, /\[PHONE\]/u);
  assert.doesNotMatch(promptText, /090-1234-5678|Cloudflare API_KEY|sk-live-1234567890abcdefghijkl/u);
  assert.match(telegramBody.text, /ノート作成はできるよ/u);
  assert.match(telegramBody.text, /D1に保存/u);
  assert.doesNotMatch(telegramBody.text, /機能はありません/u);
});

test('natural undo archives the last created note without physically deleting it', async (t) => {
  const writes = [];
  const action = { action_id: 4, note_id: 'tg:123:14', action_type: 'create', before_title: null, before_content: null, before_hash: null, after_hash: 'after' };
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async all() { return { results: [] }; },
    async first() {
      if (sql.includes('SELECT action_id, note_id')) return action;
      if (sql.includes('SELECT id, path, title, content, content_hash')) return { id: action.note_id, path: null, title: '新規知識', content: '本文', content_hash: 'after' };
      if (sql.includes('SELECT id, NULL AS path, title, content, content_hash')) return { id: action.note_id, path: null, title: '新規知識', content: '本文', content_hash: 'after' };
      return null;
    },
    async run() { writes.push({ sql, params: this.params }); return { meta: { changes: 1 } }; }
  }; } };
  const originalFetch = globalThis.fetch;
  let telegramBody;
  globalThis.fetch = async (_url, init) => { telegramBody = JSON.parse(init.body); return new Response(JSON.stringify({ ok: true }), { status: 200 }); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 106, message: { message_id: 15, chat: { id: 123 }, text: '今のなし' } })
  }), { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: '123', TELEGRAM_BOT_TOKEN: 'bot-token', DB: db });
  assert.equal(response.status, 200);
  assert.ok(writes.some((item) => item.sql.includes("SET deleted_at = ?, ai_allowed = 0, review_state = 'deleted'")));
  assert.doesNotMatch(writes.map((item) => item.sql).join('\n'), /DELETE FROM telegram_notes/);
  assert.match(telegramBody.text, /履歴は残してある/);
});

test('natural append preserves history and the following undo restores prior content', async (t) => {
  const writes = [];
  const note = { id: 'project.md', path: 'project.md', title: 'Project', content: '既存の決定事項。', content_hash: 'before-hash' };
  let action = null;
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async all() {
      if (sql.includes('relevance')) return { results: [{ ...note, ai_allowed: 1, source: 'obsidian', knowledge_type: 'fact', knowledge_scope: 'project' }] };
      return { results: [] };
    },
    async first() {
      if (sql.includes('SELECT action_id FROM telegram_note_actions WHERE chat_id')) return null;
      if (sql.includes('SELECT action_id, note_id')) return action;
      if (sql.includes('SELECT id, path, title, content, content_hash FROM notes')) return note;
      return null;
    },
    async run() {
      writes.push({ sql, params: this.params });
      if (sql.includes('UPDATE notes SET content =')) {
        [note.content, note.content_hash] = [this.params[0], this.params[1]];
      } else if (sql.includes('UPDATE notes SET title = ?, content = ?')) {
        [note.content, note.content_hash] = [this.params[1], this.params[2]];
      }
      if (sql.includes("INSERT INTO telegram_note_actions") && sql.includes("'append'")) {
        action = { action_id: 5, note_id: note.id, action_type: 'append', before_title: 'Project', before_content: '既存の決定事項。', before_hash: 'before-hash', after_hash: this.params[6] };
      }
      return { meta: { changes: 1 } };
    }
  }; } };
  const originalFetch = globalThis.fetch;
  let telegramBody;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        reply: '記録しておくね。', source_ids: ['project.md'],
        capture: { action: 'append', confidence: 0.98, target_id: 'project.md', title: 'Project', content: '決定した期限は来月末。', kind: 'rationale', scope: 'project' },
        improvement: { category: 'none' }
      }) }] } }] }), { status: 200 });
    }
    telegramBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const env = { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: '123', TELEGRAM_BOT_TOKEN: 'bot-token', GEMINI_API_KEY: 'gemini-key', DB: db };
  const append = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 110, message: { message_id: 19, chat: { id: 123 }, text: 'その決定事項だけど、期限は来月末になった。' } })
  }), env);
  assert.equal(append.status, 200);
  assert.match(note.content, /来月末/);
  assert.ok(writes.some((item) => item.sql.includes('INSERT INTO note_revisions')));
  assert.match(telegramBody.text, /追記したよ/);
  const undone = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 111, message: { message_id: 20, chat: { id: 123 }, text: '今のなし' } })
  }), env);
  assert.equal(undone.status, 200);
  assert.equal(note.content, '既存の決定事項。');
  assert.match(telegramBody.text, /戻したよ/);
});

test('improvement proposals require a separate user approval before becoming active', async (t) => {
  const writes = [];
  let pending = { candidate_id: 9, category: 'response_style', proposal: '回答は短く要点から伝える' };
  let activeRule = null;
  let policyVersion = 0;
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async all() { return { results: sql.includes('SELECT rule_id, category, rule_text') && activeRule ? [activeRule] : [] }; },
    async first() {
      if (sql.includes('SELECT candidate_id, category, proposal')) return pending;
      if (sql.includes("role = 'assistant'")) return { content: '改善候補に記録したよ。反映してよければ「反映して」と言ってね。' };
      if (sql.includes('SELECT rule_id, version')) return activeRule;
      if (sql.includes('COALESCE(MAX(version)')) return { version: policyVersion };
      return null;
    },
    async run() {
      writes.push({ sql, params: this.params });
      if (sql.includes('INSERT INTO bot_behavior_rules')) activeRule = { rule_id: 1, category: this.params[0], rule_text: this.params[1], version: this.params[2] };
      if (sql.includes('UPDATE bot_behavior_rules SET active = 0')) activeRule = null;
      if (sql.includes('INSERT INTO bot_policy_revisions')) policyVersion = this.params[0];
      return { meta: { changes: 1 } };
    }
  }; } };
  const originalFetch = globalThis.fetch;
  let telegramBody;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        reply: 'わかった。', source_ids: [], capture: { action: 'none' },
        improvement: { category: 'response_style', proposal: '回答は短く要点から伝える' }
      }) }] } }] }), { status: 200 });
    }
    telegramBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const post = (updateId, messageId, text) => worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: updateId, message: { message_id: messageId, chat: { id: 123 }, text } })
  }), { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: '123', TELEGRAM_BOT_TOKEN: 'bot-token', GEMINI_API_KEY: 'gemini-key', DB: db });
  const proposed = await post(107, 16, '次からは短く要点から返してほしい。');
  assert.equal(proposed.status, 200);
  assert.ok(writes.some((item) => item.sql.includes('INSERT INTO bot_improvement_candidates')));
  const approved = await post(108, 17, '反映して');
  assert.equal(approved.status, 200);
  assert.ok(writes.some((item) => item.sql.includes('INSERT INTO bot_behavior_rules')));
  assert.ok(writes.some((item) => item.sql.includes('INSERT INTO bot_policy_revisions')));
  assert.match(telegramBody.text, /設定 v1/);
  const reverted = await post(109, 18, '直前の改善を戻して');
  assert.equal(reverted.status, 200);
  assert.ok(writes.some((item) => item.sql.includes('UPDATE bot_behavior_rules SET active = 0')));
  assert.match(telegramBody.text, /戻したよ/);
});

test('Telegram /save stores a note explicitly and strips the command prefix', async (t) => {
  const writes = [];
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async all() { return { results: [] }; },
    async first() { return null; },
    async run() { writes.push({ sql, params: this.params }); return { meta: { changes: 1 } }; }
  }; } };
  const originalFetch = globalThis.fetch;
  let telegramBody;
  globalThis.fetch = async (_url, init) => {
    telegramBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 102, message: { message_id: 10, chat: { id: 123 }, text: '/save 来週の予定は水曜日です。' } })
  }), { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: '123', TELEGRAM_BOT_TOKEN: 'bot-token', DB: db });
  assert.equal(response.status, 200);
  const noteWrite = writes.find((item) => item.sql.includes('INSERT OR IGNORE INTO telegram_notes'));
  assert.ok(noteWrite);
  assert.equal(noteWrite.params[4], '来週の予定は水曜日です。');
  assert.match(telegramBody.text, /ノートを保存したよ/);
  assert.match(telegramBody.text, /AI設定がないため整理は止まって/);
});

test('natural Telegram summary request turns recent chat into a saved knowledge note', async (t) => {
  const writes = [];
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async all() {
      if (sql.includes('FROM telegram_messages')) return { results: [{ role: 'user', content: '会議は金曜日です。' }, { role: 'assistant', content: '了解しました。' }] };
      return { results: [] };
    },
    async first() { return null; },
    async run() { writes.push({ sql, params: this.params }); return { meta: { changes: 1 } }; }
  }; } };
  const originalFetch = globalThis.fetch;
  let telegramBody;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '## 決定事項\n- 会議は金曜日。' }] } }] }), { status: 200 });
    }
    telegramBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 103, message: { message_id: 11, chat: { id: 123 }, text: 'ここまでに出た知識まとめて' } })
  }), { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: '123', TELEGRAM_BOT_TOKEN: 'bot-token', GEMINI_API_KEY: 'gemini-key', DB: db });
  assert.equal(response.status, 200);
  const noteWrite = writes.find((item) => item.sql.includes('INSERT OR IGNORE INTO telegram_notes'));
  assert.ok(noteWrite);
  assert.match(noteWrite.params[4], /会議は金曜日/);
  assert.match(telegramBody.text, /ナレッジに保存したよ/);
});

test('natural Telegram reorganization request targets the named approved note', async (t) => {
  const target = { id: 'project.md', path: 'project.md', title: 'Project', content: '計画を整理したメモです。', content_hash: 'hash', updated_at: '2026-01-01', ai_allowed: 1, sensitivity: 'unknown', source: 'obsidian' };
  const updates = [];
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async all() {
      if (sql.includes('relevance')) return { results: [target] };
      if (sql.includes('AS source') && sql.includes('organized_hash')) return { results: [target] };
      return { results: [] };
    },
    async first() { return null; },
    async run() { updates.push({ sql, params: this.params }); return { meta: { changes: 1 } }; }
  }; } };
  const originalFetch = globalThis.fetch;
  let telegramBody;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"summary":"計画の要点です。","tags":["計画"],"related":[]}' }] } }] }), { status: 200 });
    }
    telegramBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await worker.fetch(new Request('https://example.test/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 104, message: { message_id: 12, chat: { id: 123 }, text: 'Project再整理して' } })
  }), { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: '123', TELEGRAM_BOT_TOKEN: 'bot-token', GEMINI_API_KEY: 'gemini-key', DB: db });
  assert.equal(response.status, 200);
  assert.match(telegramBody.text, /再整理したよ/);
  assert.ok(updates.some((item) => item.sql.includes('organized_hash = NULL')));
  assert.ok(updates.some((item) => item.sql.includes('SET summary = ?')));
});

test('correcting a Telegram note to remove credentials restores its default AI eligibility', async () => {
  const updates = [];
  const db = { prepare(sql) { let params = []; return {
    bind(...args) { params = args; return this; },
    async first() {
      if (sql.includes('SELECT id FROM telegram_notes')) return { id: 'tg:123:4' };
      if (sql.includes('SELECT id, path, title, content, content_hash, ai_allowed, review_state')) return { id: 'tg:123:4', title: 'test', content: 'API_KEY=badsecret123456789', content_hash: 'old', ai_allowed: 0, review_state: 'blocked_credentials' };
      return null;
    },
    async run() { updates.push({ sql, params }); return { meta: { changes: 1 } }; }
  }; } };
  const response = await worker.fetch(new Request('https://example.test/api/notes/tg%3A123%3A4/correction', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ content: '会議の予定を記録します。' })
  }), { API_TOKEN: 'token', DB: db });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).aiAllowed, true);
  const update = updates.find((item) => item.sql.includes("SET title = ?") && item.sql.includes("ai_allowed = ?"));
  assert.equal(update.params.at(-2), 1);
});

test('note archive and restore use tombstones and preserve the prior AI permission', async () => {
  const writes = [];
  let active = true;
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async first() {
      if (sql.includes('SELECT id FROM telegram_notes')) return null;
      if (sql.includes('SELECT id FROM notes')) return active ? { id: 'fact.md' } : null;
      if (sql.includes('SELECT ai_allowed, review_state')) return { ai_allowed: 1, review_state: 'ready' };
      if (sql.includes('SELECT id, content, deleted_at FROM notes')) return active ? null : { id: 'fact.md', content: '確認済みの事実。', deleted_at: '2026-01-01' };
      if (sql.includes('SELECT archive_event_id')) return { archive_event_id: 3, previous_ai_allowed: 1, previous_review_state: 'ready' };
      return null;
    },
    async run() {
      writes.push({ sql, params: this.params });
      if (sql.includes("SET deleted_at = ?, ai_allowed = 0")) active = false;
      if (sql.includes('SET deleted_at = NULL')) active = true;
      return { meta: { changes: 1 } };
    }
  }; } };
  const env = { API_TOKEN: 'token', DB: db };
  const archived = await worker.fetch(new Request('https://example.test/api/notes/fact.md', { method: 'DELETE', headers: { authorization: 'Bearer token' } }), env);
  assert.equal(archived.status, 200);
  assert.ok(writes.some((item) => item.sql.includes('INSERT INTO note_archive_events')));
  const restored = await worker.fetch(new Request('https://example.test/api/notes/fact.md/restore', { method: 'POST', headers: { authorization: 'Bearer token' } }), env);
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).aiAllowed, true);
  assert.ok(writes.some((item) => item.sql.includes('UPDATE note_archive_events SET restored_at')));
  assert.doesNotMatch(writes.map((item) => item.sql).join('\n'), /DELETE FROM notes/);
});

test('Telegram and retry schema keeps Telegram IDs separate from file paths', async () => {
  const migration = await readFile(new URL('../migrations/0003_telegram_workflow.sql', import.meta.url), 'utf8');
  assert.match(migration, /CREATE TABLE telegram_notes/);
  assert.match(migration, /id TEXT PRIMARY KEY/);
  assert.match(migration, /organization_failures/);
  assert.match(migration, /next_retry_at/);
  assert.match(migration, /CREATE TABLE note_relations/);
  assert.doesNotMatch(migration, /DROP TABLE notes/);
});

test('conversation memory and self-improvement schema is reversible and approval-gated', async () => {
  const migration = await readFile(new URL('../migrations/0005_conversation_memory.sql', import.meta.url), 'utf8');
  assert.match(migration, /CREATE TABLE telegram_note_actions/);
  assert.match(migration, /CREATE UNIQUE INDEX idx_telegram_note_actions_source/);
  assert.match(migration, /CREATE TABLE bot_improvement_candidates/);
  assert.match(migration, /CREATE TABLE bot_behavior_rules/);
  assert.match(migration, /CREATE TABLE bot_policy_revisions/);
  assert.match(migration, /CREATE TABLE note_archive_events/);
  assert.doesNotMatch(migration, /DROP TABLE|DELETE FROM notes|DELETE FROM telegram_notes/i);
});

test('sync client is non-destructive and skips attachment files', async () => {
  const source = await readFile(new URL('../scripts/sync.mjs', import.meta.url), 'utf8');
  assert.match(source, /endsWith\('\.md'\)/);
  assert.match(source, /never deletes remote notes/i);
  assert.match(source, /\.obsidian/);
});

test('bidirectional sync manifest and content export stay behind API token auth', async () => {
  const queries = [];
  const db = { prepare(sql) { return {
    bind(...params) { this.params = params; return this; },
    async all() { queries.push({ sql, params: this.params }); return { results: [{ id: 'note.md', path: 'note.md', title: 'Note', contentHash: 'hash', source: 'obsidian' }] }; },
    async first() { queries.push({ sql, params: this.params }); return { id: 'tg:123:4', path: null, title: 'Saved', content: 'A saved note', contentHash: 'hash2', source: 'telegram' }; }
  }; } };
  const unauthorized = await worker.fetch(new Request('https://example.test/api/sync/manifest'), { DB: db, API_TOKEN: 'token' });
  assert.equal(unauthorized.status, 401);
  const manifest = await worker.fetch(new Request('https://example.test/api/sync/manifest?limit=10', { headers: { authorization: 'Bearer token' } }), { DB: db, API_TOKEN: 'token' });
  assert.equal(manifest.status, 200);
  assert.equal((await manifest.json()).notes[0].id, 'note.md');
  const exported = await worker.fetch(new Request('https://example.test/api/sync/export', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['tg:123:4'] })
  }), { DB: db, API_TOKEN: 'token' });
  assert.equal(exported.status, 200);
  assert.equal((await exported.json()).notes[0].content, 'A saved note');
  assert.equal(queries.at(-1).params[0], 'tg:123:4');
});

import worker from '../src/index.js';
import { inspectAndRedact } from '../src/privacy.js';

test('privacy gate redacts direct identifiers, allows health notes, and blocks actual credentials', () => {
  const safe = inspectAndRedact('連絡先は test@example.com、電話は 090-1234-5678 です。口座番号は 12345678、カード番号は 4111 1111 1111 1111、個人番号は 123456789012。住所は東京都千代田区千代田1-1。');
  assert.equal(safe.ok, true);
  assert.doesNotMatch(safe.text, /test@example\.com|090-1234-5678/);
  assert.match(safe.text, /\[EMAIL\]/);
  assert.match(safe.text, /\[PHONE\]/);
  assert.doesNotMatch(safe.text, /12345678|4111 1111 1111 1111|123456789012|東京都千代田区千代田1-1/);
  assert.match(safe.text, /\[ACCOUNT_NUMBER\]/);
  assert.match(safe.text, /\[CARD_NUMBER\]/);
  assert.match(safe.text, /\[PERSONAL_ID\]/);
  assert.match(safe.text, /\[ADDRESS\]/);
  const custom = inspectAndRedact('私の秘密の呼び名は桜色です。', { blocklist: '桜色' });
  assert.equal(custom.ok, true);
  assert.doesNotMatch(custom.text, /桜色/);
  assert.match(custom.text, /\[REDACTED\]/);
  const health = inspectAndRedact('クローン病の病歴と服薬について相談したい');
  assert.equal(health.ok, true);
  assert.ok(health.findings.includes('health'));
  assert.match(health.text, /クローン病/);

  const credentialMention = inspectAndRedact('APIキーの管理方法とパスワードの決め方を相談したい');
  assert.equal(credentialMention.ok, true);
  const actualCredential = inspectAndRedact('API_KEY=sk-live-1234567890abcdefghijkl');
  assert.equal(actualCredential.ok, false);
  assert.ok(actualCredential.findings.includes('credentials'));
  assert.doesNotMatch(actualCredential.text, /sk-live-1234567890abcdefghijkl/);
});

test('health content is not held; direct financial identifiers and configured terms are replaced', async () => {
  const db = mockDb([{ id: 'health.md', path: 'health.md', title: 'health', content: 'クローン病の病歴と服薬について記録したメモです。口座番号は 12345678 です。', tags_json: '[]', summary: null, updated_at: '2026-01-01', ai_allowed: 1, sensitivity: 'unknown' }]);
  const response = await worker.fetch(new Request('https://example.test/api/ai-preview', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: '病歴と服薬について' })
  }), { API_TOKEN: 'token', DB: db });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.sendable, true);
  assert.match(data.payloadPreview, /クローン病の病歴と服薬/);
  assert.doesNotMatch(data.payloadPreview, /12345678/);
  assert.match(data.payloadPreview, /\[ACCOUNT_NUMBER\]/);
  assert.ok(data.findings.includes('health'));
});

test('automatic organization sends redacted sensitive notes from both sources without confirmation hold', async (t) => {
  const notes = [
    { id: 'health.md', title: 'Health', content: '病歴はクローン病です。口座番号は 12345678。住所は東京都千代田区千代田1-1。', content_hash: 'obsidian-hash', updated_at: '2026-01-01', ai_allowed: 1, knowledge_type: 'unknown', knowledge_scope: 'project', source: 'obsidian' },
    { id: 'tg:123:88', title: 'Health note', content: '服薬を記録。カード番号は 4111 1111 1111 1111。', content_hash: 'telegram-hash', updated_at: '2026-01-02', ai_allowed: 1, knowledge_type: 'unknown', knowledge_scope: 'project', source: 'telegram' }
  ];
  const writes = [];
  const queries = [];
  const db = { prepare(sql) { let params = []; return {
    bind(...args) { params = args; return this; },
    async all() {
      queries.push(sql);
      if (sql.includes('FROM notes WHERE deleted_at IS NULL AND ai_allowed = 1')) return { results: [notes[0]] };
      if (sql.includes('FROM telegram_notes WHERE deleted_at IS NULL AND ai_allowed = 1')) return { results: [notes[1]] };
      return { results: [] };
    },
    async first() { if (sql.includes('SELECT organization_failures')) return { organization_failures: 0 }; return null; },
    async run() { writes.push({ sql, params }); return { meta: { changes: 1 } }; }
  }; } };
  const originalFetch = globalThis.fetch;
  const prompts = [];
  globalThis.fetch = async (_url, init) => {
    prompts.push(JSON.parse(init.body).contents[0].parts[0].text);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"summary":"記録しました。","tags":[],"related":[],"knowledge_type":"fact","knowledge_scope":"project"}' }] } }] }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const response = await worker.fetch(new Request('https://example.test/api/organize', {
    method: 'POST', headers: { authorization: 'Bearer token' }
  }), { API_TOKEN: 'token', GEMINI_API_KEY: 'gemini-key', DB: db });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.organized, 2);
  assert.equal(data.blocked, 0);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /クローン病/);
  assert.match(prompts[0], /\[ACCOUNT_NUMBER\]/);
  assert.match(prompts[0], /\[ADDRESS\]/);
  assert.doesNotMatch(prompts[0], /12345678|東京都千代田区千代田1-1/);
  assert.match(prompts[1], /\[CARD_NUMBER\]/);
  assert.doesNotMatch(prompts[1], /4111 1111 1111 1111/);
  const selectionSql = queries.filter((sql) => sql.includes('FROM notes WHERE deleted_at IS NULL AND ai_allowed = 1') || sql.includes('FROM telegram_notes WHERE deleted_at IS NULL AND ai_allowed = 1'));
  assert.equal(selectionSql.length, 2);
  assert.ok(selectionSql.every((sql) => sql.includes("review_state = 'ready'") && !sql.includes('pending_confirmation')));
});

test('a note containing an actual credential is excluded from the AI payload', async () => {
  const db = mockDb([
    { id: 'credential.md', path: 'credential.md', title: 'credentials', content: 'API_KEY=sk-live-1234567890abcdefghijkl', tags_json: '[]', summary: null, updated_at: '2026-01-01', ai_allowed: 1 },
    { id: 'safe.md', path: 'safe.md', title: 'safe', content: '整理方針のメモです。', tags_json: '[]', summary: null, updated_at: '2026-01-02', ai_allowed: 1 }
  ]);
  const response = await worker.fetch(new Request('https://example.test/api/ai-preview', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: '整理方針' })
  }), { API_TOKEN: 'token', DB: db });
  const data = await response.json();
  assert.equal(data.sendable, true);
  assert.doesNotMatch(data.payloadPreview, /sk-live-1234567890abcdefghijkl/);
  assert.ok(data.blockedNotes.some((note) => note.reason === 'credential_detected'));
});

test('a credential anywhere in an approved note blocks preview even when outside the selected excerpt', async () => {
  const content = `整理方針のメモです。${'安全な補足情報。'.repeat(3000)}\nAPI_KEY=sk-live-1234567890abcdefghijkl`;
  const db = mockDb([{ id: 'long.md', path: 'long.md', title: 'long', content, tags_json: '[]', summary: null, updated_at: '2026-01-01', ai_allowed: 1, sensitivity: 'user-approved' }]);
  const response = await worker.fetch(new Request('https://example.test/api/ai-preview', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: '整理方針' })
  }), { API_TOKEN: 'token', DB: db });
  const data = await response.json();
  assert.equal(data.sendable, false);
  assert.ok(data.blockedNotes.some((note) => note.reason === 'credential_detected'));
  assert.doesNotMatch(data.payloadPreview, /sk-live-1234567890abcdefghijkl/);
});

test('AI request is rejected unless a user explicitly confirms sending', async () => {
  const response = await worker.fetch(new Request('https://example.test/api/ask', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: '整理方針を教えて' })
  }), { API_TOKEN: 'token', GEMINI_API_KEY: 'test-key' });
  assert.equal(response.status, 428);
  assert.equal((await response.json()).code, 'confirmation_required');
});

test('unapproved notes are never included in an AI preview', async () => {
  const db = mockDb([{ id: 'private.md', path: 'private.md', title: 'private', content: '整理方針のメモです。', tags_json: '[]', summary: null, updated_at: '2026-01-01', ai_allowed: 0 }]);
  const response = await worker.fetch(new Request('https://example.test/api/ai-preview', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: '整理方針' })
  }), { API_TOKEN: 'token', DB: db });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.sendable, false);
  assert.equal(data.payloadPreview, '');
  assert.equal(data.blockedNotes[0].reason, 'not_approved');
});

test('confirmed AI request sends only redacted approved excerpts, never note path or title', async (t) => {
  const db = mockDb([{ id: 'secret-folder/plan.md', path: 'secret-folder/plan.md', title: '個人の計画', content: '整理方針です。連絡先 test@example.com を含みます。', tags_json: '[]', summary: null, updated_at: '2026-01-01', ai_allowed: 1 }]);
  const originalFetch = globalThis.fetch;
  let sentBody;
  globalThis.fetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '整理方針です。[1]' }] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const env = { API_TOKEN: 'token', GEMINI_API_KEY: 'test-key', DB: db };
  const previewResponse = await worker.fetch(new Request('https://example.test/api/ai-preview', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: '整理方針' })
  }), env);
  const preview = await previewResponse.json();
  assert.equal(preview.sendable, true);
  const response = await worker.fetch(new Request('https://example.test/api/ask', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: '整理方針', confirmSend: true, confirmationToken: preview.confirmationToken })
  }), env);
  assert.equal(response.status, 200);
  const sentText = sentBody.contents[0].parts[0].text;
  assert.doesNotMatch(sentText, /test@example\.com|secret-folder\/plan\.md|個人の計画/);
  assert.match(sentText, /\[EMAIL\]/);
});


test('AI send rejects a stale or missing preview confirmation token', async () => {
  const db = mockDb([{ id: 'plan.md', path: 'plan.md', title: 'Plan', content: '整理方針のメモです。', tags_json: '[]', summary: null, updated_at: '2026-01-01', ai_allowed: 1 }]);
  const response = await worker.fetch(new Request('https://example.test/api/ask', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: '整理方針', confirmSend: true, confirmationToken: 'stale' })
  }), { API_TOKEN: 'token', GEMINI_API_KEY: 'test-key', DB: db });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'preview_mismatch');
});

function mockDb(notes) {
  return {
    prepare(sql) {
      let params = [];
      return {
        bind(...args) { params = args; return this; },
        async all() {
          if (sql.includes('FROM notes') && sql.includes('relevance')) return { results: notes };
          return { results: [] };
        },
        async first() { return null; },
        async run() { return { meta: { changes: 1 } }; }
      };
    }
  };
}

test('automatic organization retries only due notes with AI permission', async () => {
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(source, /deleted_at IS NULL AND ai_allowed = 1 AND review_state = 'ready' AND \(next_retry_at IS NULL OR next_retry_at <= \?\)/);
  assert.match(source, /organization_failures = \?, last_failure_stage = \?, next_retry_at = \?/);
  assert.match(source, /ctx\.waitUntil\(runScheduledMaintenance/);
  assert.match(source, /自動整理に失敗したよ。ノートはD1に残して、次の再試行に回したよ。原因はまだ特定できていないよ。/);
  assert.doesNotMatch(source, /ノート本文は保護されていて/);
});

test('worker serves the bundled UI without a static-assets binding', async () => {
  const response = await worker.fetch(new Request('https://example.test/'), {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const html = await response.text();
  assert.match(html, /Akatuki Knowledge/);
  assert.match(html, /この内容をGeminiに送信/);
});


test('project identifiers are consistent and the deploy bundle is self-contained', async () => {
  const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  const bundle = await readFile(new URL('../dist/worker.js', import.meta.url), 'utf8');
  assert.equal(config.name, 'akatuki-knowledge');
  assert.equal(config.main, 'dist/worker.js');
  assert.match(source, /service: "akatuki-knowledge"/);
  assert.doesNotMatch(bundle, /^import /m);
  assert.match(bundle, /Akatuki Knowledge/);
});

test('scheduled AI configuration failures are persisted and sent to Telegram without exposing note content', async (t) => {
  const sent = [];
  const sql = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const db = {
    prepare(query) {
      sql.push(query);
      let params = [];
      return {
        bind(...args) { params = args; return this; },
        async all() {
          if (query.includes('FROM bot_alerts')) return { results: [{ alert_key: params[0], category: 'configuration', occurrences: 1, send_attempts: 0 }] };
          return { results: [] };
        },
        async run() { return { meta: { changes: 1 } }; },
        async first() { return null; }
      };
    }
  };
  let scheduledWork;
  worker.scheduled({}, { DB: db, TELEGRAM_ALLOWED_CHAT_ID: '8913169731', TELEGRAM_BOT_TOKEN: 'bot-token' }, {
    waitUntil(promise) { scheduledWork = promise; }
  });
  await scheduledWork;
  assert.ok(sql.some((query) => query.includes('INSERT INTO bot_alerts')));
  assert.ok(sql.some((query) => query.includes("status = 'sending'")));
  assert.ok(sql.some((query) => query.includes("status = 'sent'")));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, '8913169731');
  assert.match(sent[0].text, /AI処理に必要な設定/);
  assert.doesNotMatch(sent[0].text, /本文|内容|token|bot-token/i);
});

test('Gemini quota failures are recorded with a retry and a privacy-safe Telegram alert category', async (t) => {
  const writes = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED: quota exceeded' } }), { status: 429 });
  t.after(() => { globalThis.fetch = originalFetch; });
  const note = { id: 'note-1', title: 'Private title', content: 'Private note body', content_hash: 'hash-1', updated_at: '2026-10-18', sensitivity: 'unknown', source: 'obsidian' };
  const db = {
    prepare(query) {
      let params = [];
      return {
        bind(...args) { params = args; return this; },
        async all() {
          if (query.includes('FROM notes WHERE deleted_at IS NULL AND ai_allowed = 1')) return { results: [note] };
          return { results: [] };
        },
        async first() {
          if (query.includes('SELECT organization_failures')) return { organization_failures: 0 };
          return null;
        },
        async run() { writes.push({ query, params }); return { meta: { changes: 1 } }; }
      };
    }
  };
  const response = await worker.fetch(new Request('https://example.test/api/organize', {
    method: 'POST', headers: { authorization: 'Bearer token' }
  }), { API_TOKEN: 'token', GEMINI_API_KEY: 'gemini-key', DB: db });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).failed, 1);
  const alert = writes.find(({ query }) => query.includes('INSERT INTO bot_alerts'));
  assert.ok(alert);
  assert.equal(alert.params[1], 'gemini_limit');
  assert.ok(writes.some(({ query, params }) => query.includes('organization_failures = ?') && params[0] === 1));
  const retryWrite = writes.find(({ query }) => query.includes('last_failure_stage = ?'));
  assert.ok(retryWrite);
  assert.equal(retryWrite.params[1], 'gemini_call');
  assert.doesNotMatch(JSON.stringify(retryWrite.params), /Private title|Private note body|quota exceeded/);
  assert.doesNotMatch(JSON.stringify(alert.params), /Private title|Private note body|quota exceeded/);
});
