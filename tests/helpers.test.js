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

test('Telegram and retry schema keeps Telegram IDs separate from file paths', async () => {
  const migration = await readFile(new URL('../migrations/0003_telegram_workflow.sql', import.meta.url), 'utf8');
  assert.match(migration, /CREATE TABLE telegram_notes/);
  assert.match(migration, /id TEXT PRIMARY KEY/);
  assert.match(migration, /organization_failures/);
  assert.match(migration, /next_retry_at/);
  assert.match(migration, /CREATE TABLE note_relations/);
  assert.doesNotMatch(migration, /DROP TABLE notes/);
});

test('sync client is non-destructive and skips attachment files', async () => {
  const source = await readFile(new URL('../scripts/sync.mjs', import.meta.url), 'utf8');
  assert.match(source, /endsWith\('\.md'\)/);
  assert.match(source, /never deletes remote notes/i);
  assert.match(source, /\.obsidian/);
});

import worker from '../src/index.js';
import { inspectAndRedact } from '../src/privacy.js';

test('privacy gate redacts direct identifiers, allows health notes, and blocks actual credentials', () => {
  const safe = inspectAndRedact('連絡先は test@example.com、電話は 090-1234-5678 です。');
  assert.equal(safe.ok, true);
  assert.doesNotMatch(safe.text, /test@example\.com|090-1234-5678/);
  assert.match(safe.text, /\[EMAIL\]/);
  assert.match(safe.text, /\[PHONE\]/);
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

test('health and financial words are not held; configured terms and direct identifiers are replaced', async () => {
  const db = mockDb([{ id: 'health.md', path: 'health.md', title: 'health', content: 'クローン病の病歴と服薬について記録したメモです。口座番号は 12345678 です。', tags_json: '[]', summary: null, updated_at: '2026-01-01', ai_allowed: 1, sensitivity: 'unknown' }]);
  const response = await worker.fetch(new Request('https://example.test/api/ai-preview', {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: '病歴と服薬について' })
  }), { API_TOKEN: 'token', DB: db });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.sendable, true);
  assert.match(data.payloadPreview, /クローン病の病歴と服薬/);
  assert.ok(data.findings.includes('health'));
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
  assert.match(source, /organization_failures = \?, next_retry_at = \?/);
  assert.match(source, /ctx\.waitUntil\(organizePending/);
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
