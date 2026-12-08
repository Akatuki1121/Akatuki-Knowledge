import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Behavioural tests for extractTags / frontmatterTags, extracted from the
// Worker bundle (the established pattern for this repository).
//
// The fixtures reproduce the tag shapes production actually holds
// (measured against live D1 on 2026-12-08): the vault's declared tags sit
// in the YAML frontmatter as quoted "#tag" values, in inline or block
// lists, or as bare words without "#". The old extractor only scanned
// the body for hashtags, so none of those declarations reached
// tags_json: 705 of 1,604 live notes declared frontmatter tags while
// their tags_json was "[]", and GET /api/notes/count?tag= answered 0
// for every real tag. The count endpoint matches tags_json elements
// exactly (bare tag, no "#"), which is the form these tests pin.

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
  sliceFunction("function frontmatterTags(content)"),
  sliceFunction("function extractTags(content, supplied)")
];
const extractTags = new Function(
  "__name", "__name6",
  `${blocks.join("\n")}\nreturn extractTags;`
)((fn) => fn, (fn) => fn);

// Inline list of quoted "#tag" values (the monthly-summary shape).
assert.deepEqual(
  extractTags("---\ntags: [\"#月次集約\"]\n---\n\n# 見出し\n本文"),
  ["月次集約"]
);

// Block list of quoted "#tag" values.
assert.deepEqual(
  extractTags("---\ntags:\n  - \"#日常\"\n  - \"#知識\"\n  - \"#開発\"\n  - \"#規律\"\n  - \"#月次集約\"\n---\n# 本文"),
  ["日常", "知識", "開発", "規律", "月次集約"]
);

// The same block list with CRLF line endings.
assert.deepEqual(
  extractTags("---\r\ntags:\r\n  - \"#インシデント\"\r\n  - \"#文字化け\"\r\n---\r\n# 本文"),
  ["インシデント", "文字化け"]
);

// Inline list of bare words (no "#", no quotes).
assert.deepEqual(
  extractTags("---\ntags: [Purge, 課金, Stripe, Cloudflare, 引き継ぎ]\n---\n\n# 本文"),
  ["Purge", "課金", "Stripe", "Cloudflare", "引き継ぎ"]
);

// Block list of bare words.
assert.deepEqual(
  extractTags("---\ntags:\n  - Purge\n  - 未解決\n  - タスク\n---\n# 本文"),
  ["Purge", "未解決", "タスク"]
);

// A single scalar value, and an empty declaration.
assert.deepEqual(extractTags("---\ntags: Purge\n---\n本文"), ["Purge"]);
assert.deepEqual(extractTags("---\ntags:\n---\n本文"), []);

// Frontmatter tags and body hashtags combine, frontmatter first, deduped.
assert.deepEqual(
  extractTags("---\ntags: [\"#AI\"]\n---\n本文で #哲学 と #AI に触れる"),
  ["AI", "哲学"]
);

// Without frontmatter, the historical body hashtag scan is unchanged.
assert.deepEqual(extractTags("本文 #開発 メモ"), ["開発"]);
assert.deepEqual(extractTags("タグの無い本文"), []);

// A `tags:` line in the body is prose, not a declaration.
assert.deepEqual(extractTags("本文\ntags: [Purge]\n続き"), []);

// The stored form is exactly what the count endpoint matches: the bare
// tag as a JSON array element, no leading "#".
assert.equal(
  JSON.stringify(extractTags("---\ntags:\n  - \"#月次集約\"\n---\n本文")),
  "[\"月次集約\"]"
);

// The supplied-array path keeps its normalization (trim, strip "#").
assert.deepEqual(extractTags("本文", ["#a", " b ", "#a", ""]), ["a", "b"]);

console.log("PASS: extractTags reads frontmatter tag declarations in the production shapes and keeps the body hashtag scan.");
