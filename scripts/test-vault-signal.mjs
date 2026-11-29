import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Behavioural tests for the YAOS change-signal receiver (POST /sync/signal).
// The handler is extracted from the Worker bundle (the established pattern
// for this repository) and run against a fake app_meta store with the pull
// runner stubbed, so the checks cover authentication, body validation, the
// activity mark, and the claim gate without touching a real pull.

const rawSource = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
const source = rawSource.replace(/\\u([0-9a-fA-F]{4})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 16)));

function sliceFunction(name) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const plainStart = source.indexOf(`function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : plainStart;
  const marker = `__name(${name}, "${name}");`;
  const end = source.indexOf(marker, start);
  assert.ok(start >= 0 && end > start, `Could not extract ${name} from the Worker bundle`);
  return source.slice(start, end);
}

function makeAppMetaDb() {
  const store = new Map();
  return {
    store,
    prepare() {
      let values = [];
      return {
        bind(...args) { values = args; return this; },
        async first() {
          const value = store.get(values[0]);
          return value === undefined ? null : { value };
        },
        async run() {
          store.set(values[0], values[1]);
          return { meta: { changes: 1 } };
        }
      };
    }
  };
}

const signalPullCalls = [];
const globals = {
  MAX_BODY_BYTES: 1024 * 1024,
  SCHEDULED_PULL_COOLDOWN_MS: 45e3,
  SCHEDULED_PULL_LAST_KEY: "vault_pull_scheduled_last",
  PULL_ACTIVITY_KEY: "vault_pull_activity",
  VAULT_SIGNAL_KEY_HEADER: "x-vault-signal-key",
  JSON_HEADERS2: { "content-type": "application/json", "cache-control": "no-store" },
  runVaultSignalPull: async (env, ctx, origin) => { signalPullCalls.push(origin); },
  __name: (fn) => fn,
  __name6: (fn) => fn
};

const parts = [
  sliceFunction("constantTimeEqual"),
  sliceFunction("readJson"),
  sliceFunction("readPullLastAt"),
  sliceFunction("claimPullSlot"),
  sliceFunction("claimScheduledPull"),
  sliceFunction("writeVaultPullActivity"),
  sliceFunction("handleVaultSignal")
];
const factory = new Function(...Object.keys(globals), `${parts.join("\n")}\nreturn { handleVaultSignal };`);
const { handleVaultSignal } = factory(...Object.values(globals));

function makeCtx() {
  const pending = [];
  return { pending, waitUntil(p) { pending.push(p); } };
}
function makeRequest({ key, body, rawBody } = {}) {
  const headers = new Map();
  if (key !== undefined) headers.set("x-vault-signal-key", key);
  return {
    headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
    text: async () => rawBody !== undefined ? rawBody : JSON.stringify(body)
  };
}

const KEY = "test-signal-key-0123456789";

// Missing key header -> 401, no activity write, no pull.
{
  const db = makeAppMetaDb();
  const env = { DB: db, YJS_CLIENT: {}, VAULT_SIGNAL_KEY: KEY };
  const ctx = makeCtx();
  const res = await handleVaultSignal(makeRequest({ body: { source: "yaos" } }), env, ctx, "https://example.workers.dev");
  assert.equal(res.status, 401, "missing key must be 401");
  assert.equal(db.store.has("vault_pull_activity"), false);
  assert.equal(ctx.pending.length, 0);
}

// Wrong key -> 401, no side effects.
{
  const db = makeAppMetaDb();
  const env = { DB: db, YJS_CLIENT: {}, VAULT_SIGNAL_KEY: KEY };
  const ctx = makeCtx();
  const res = await handleVaultSignal(makeRequest({ key: "wrong-key-value-0000000000", body: { source: "yaos" } }), env, ctx, "https://example.workers.dev");
  assert.equal(res.status, 401, "wrong key must be 401");
  assert.equal(db.store.has("vault_pull_activity"), false);
  assert.equal(ctx.pending.length, 0);
}

// Secret unset on the server -> 401 (fail closed).
{
  const db = makeAppMetaDb();
  const env = { DB: db, YJS_CLIENT: {} };
  const ctx = makeCtx();
  const res = await handleVaultSignal(makeRequest({ key: KEY, body: { source: "yaos" } }), env, ctx, "https://example.workers.dev");
  assert.equal(res.status, 401, "unset secret must fail closed");
}

// Malformed JSON -> 400, no side effects.
{
  const db = makeAppMetaDb();
  const env = { DB: db, YJS_CLIENT: {}, VAULT_SIGNAL_KEY: KEY };
  const ctx = makeCtx();
  const res = await handleVaultSignal(makeRequest({ key: KEY, rawBody: "{not json" }), env, ctx, "https://example.workers.dev");
  assert.equal(res.status, 400, "malformed JSON must be 400");
  assert.equal(db.store.has("vault_pull_activity"), false);
}

// Invalid body shapes -> 400.
{
  const db = makeAppMetaDb();
  const env = { DB: db, YJS_CLIENT: {}, VAULT_SIGNAL_KEY: KEY };
  const res1 = await handleVaultSignal(makeRequest({ key: KEY, body: [1, 2] }), env, makeCtx(), "https://example.workers.dev");
  assert.equal(res1.status, 400, "array body must be 400");
  const res2 = await handleVaultSignal(makeRequest({ key: KEY, body: { source: "yaos", paths: "Notes/a.md" } }), env, makeCtx(), "https://example.workers.dev");
  assert.equal(res2.status, 400, "non-array paths must be 400");
  const res3 = await handleVaultSignal(makeRequest({ key: KEY, body: { source: 42 } }), env, makeCtx(), "https://example.workers.dev");
  assert.equal(res3.status, 400, "non-string source must be 400");
  assert.equal(db.store.has("vault_pull_activity"), false);
}

// Valid signal -> 200, activity marked active, one pull started in waitUntil.
{
  signalPullCalls.length = 0;
  const db = makeAppMetaDb();
  const env = { DB: db, YJS_CLIENT: {}, VAULT_SIGNAL_KEY: KEY };
  const ctx = makeCtx();
  const res = await handleVaultSignal(makeRequest({ key: KEY, body: { source: "yaos", paths: ["Notes/a.md"] } }), env, ctx, "https://example.workers.dev");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, accepted: true, pull: "started" });
  assert.deepEqual(JSON.parse(db.store.get("vault_pull_activity")), { active: true, emptyStreak: 0 });
  assert.equal(ctx.pending.length, 1, "pull must be scheduled in waitUntil");
  await Promise.all(ctx.pending);
  assert.deepEqual(signalPullCalls, ["https://example.workers.dev"]);

  // An immediate repeat is accepted but absorbed by the claim cooldown.
  const ctx2 = makeCtx();
  const res2 = await handleVaultSignal(makeRequest({ key: KEY, body: { source: "yaos" } }), env, ctx2, "https://example.workers.dev");
  assert.equal(res2.status, 200);
  assert.deepEqual(await res2.json(), { ok: true, accepted: true, pull: "cooldown" });
  assert.equal(ctx2.pending.length, 0, "cooldown signal must not start another pull");
}

console.log("Vault signal receiver checks passed.");
