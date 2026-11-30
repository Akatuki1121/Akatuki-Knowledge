import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Behavioural tests for the outbox section of GET /sync/status. The route
// block is extracted from the Worker bundle (the established pattern for
// this repository) and run against a fake yaos_sync_jobs store, so the
// checks cover the status counts and the dead-letter breakdown by
// normalized reason code without a real D1.

const rawSource = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
const source = rawSource.replace(/\\u([0-9a-fA-F]{4})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 16)));

function sliceRouteBlock(routeSnippet) {
  const start = source.indexOf(routeSnippet);
  assert.ok(start >= 0, `Could not find route ${routeSnippet} in the Worker bundle`);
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
  throw new Error(`Unbalanced braces while extracting ${routeSnippet}`);
}

const statusBlock = sliceRouteBlock('if (url.pathname === "/sync/status" && request.method === "GET")');
assert.match(statusBlock, /deadByReason/, "the /sync/status block must build the dead-by-reason breakdown");

function makeJobsDb(jobs) {
  return {
    prepare(sql) {
      return {
        async all() {
          if (sql === "SELECT status, COUNT(*) AS count FROM yaos_sync_jobs GROUP BY status") {
            const grouped = new Map();
            for (const job of jobs) grouped.set(job.status, (grouped.get(job.status) || 0) + 1);
            return { results: [...grouped].map(([status, count]) => ({ status, count })) };
          }
          if (sql === "SELECT last_error, COUNT(*) AS count FROM yaos_sync_jobs WHERE status = 'dead' GROUP BY last_error") {
            const grouped = new Map();
            for (const job of jobs) {
              if (job.status !== "dead") continue;
              const key = job.last_error ?? null;
              grouped.set(key, (grouped.get(key) || 0) + 1);
            }
            return { results: [...grouped].map(([last_error, count]) => ({ last_error, count })) };
          }
          throw new Error("Unexpected query: " + sql);
        }
      };
    }
  };
}

async function runStatus(db) {
  const run = new Function(
    "request", "env", "url", "isAuthorized", "doFetch", "readVaultPullDiagnostics", "JSON_HEADERS2",
    `return (async () => {\n${statusBlock}\nreturn null;\n})();`
  );
  const response = await run(
    { method: "GET" },
    { DB: db },
    new URL("https://example.test/sync/status"),
    async () => true,
    async () => ({ status: 200, json: async () => ({ ok: true, stub: "do-status" }) }),
    async () => ({ skipped: "no_pull_recorded" }),
    {}
  );
  assert.ok(response, "the /sync/status block must return a response");
  return response.json();
}

{
  // Dead jobs split by reason: the "Error: " prefix is stripped, a bare
  // code merges into the same bucket, and missing errors become "unknown".
  const jobs = [
    ...Array.from({ length: 3 }, () => ({ status: "dead", last_error: "Error: vault_content_conflict" })),
    { status: "dead", last_error: "vault_content_conflict" },
    { status: "dead", last_error: null },
    { status: "dead", last_error: "" },
    ...Array.from({ length: 2 }, () => ({ status: "dead", last_error: "sync_identity_mapping_conflict" })),
    ...Array.from({ length: 5 }, () => ({ status: "sent", last_error: null })),
    ...Array.from({ length: 2 }, () => ({ status: "pending", last_error: null })),
    { status: "processing", last_error: null }
  ];
  const body = await runStatus(makeJobsDb(jobs));
  assert.equal(body.outbox.ok, true);
  assert.equal(body.outbox.pending, 2);
  assert.equal(body.outbox.processing, 1);
  assert.equal(body.outbox.sent, 5);
  assert.equal(body.outbox.dead, 8);
  assert.deepEqual(body.outbox.deadByReason, {
    vault_content_conflict: 4,
    unknown: 2,
    sync_identity_mapping_conflict: 2
  });
  const breakdownTotal = Object.values(body.outbox.deadByReason).reduce((sum, count) => sum + count, 0);
  assert.equal(breakdownTotal, body.outbox.dead, "deadByReason must add up to the directly counted dead total");
}

{
  // No dead jobs: the breakdown is an empty object, not a missing field.
  const body = await runStatus(makeJobsDb([{ status: "sent", last_error: null }]));
  assert.equal(body.outbox.dead, 0);
  assert.deepEqual(body.outbox.deadByReason, {});
}

{
  // Outbox table unavailable: the pre-existing fallback shape is unchanged.
  const failingDb = {
    prepare() {
      throw new Error("no such table: yaos_sync_jobs");
    }
  };
  const body = await runStatus(failingDb);
  assert.deepEqual(body.outbox, { ok: false, skipped: "outbox_not_migrated" });
}

console.log("test-sync-status: all assertions passed");
