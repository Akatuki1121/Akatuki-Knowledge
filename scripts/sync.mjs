#!/usr/bin/env node
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

const base = process.env.KNOWLEDGE_URL?.replace(/\/$/, '');
const token = process.env.KNOWLEDGE_API_TOKEN;
const args = process.argv.slice(2);
const force = args.includes('--force');
const vault = resolve(args.find(arg => arg !== '--force') || '.');
// Pack small notes together while leaving room below the Worker request limit.
const maxBatchNotes = 10;
const maxBatchBytes = 900_000;
const maxFileBytes = 500_000;
const skipDirs = new Set(['.obsidian', '.git', '.trash', 'node_modules', '.stversions']);
const cacheDirectory = resolve(process.env.LOCALAPPDATA || homedir(), 'AkatukiKnowledge');
const vaultKey = createHash('sha256').update(vault.toLowerCase()).digest('hex').slice(0, 20);
const cacheFile = resolve(cacheDirectory, `sync-cache-${vaultKey}.json`);
if (!base || !token) {
  console.error('Set KNOWLEDGE_URL and KNOWLEDGE_API_TOKEN before running sync.');
  process.exit(2);
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.isDirectory()) continue;
    if (entry.isDirectory() && skipDirs.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) files.push(full);
  }
  return files;
}

const files = (await walk(vault)).sort();
let batches = 0, uploaded = 0, skipped = 0;
let unchangedSkipped = 0;
let notes = [];
let cache = {};
if (!force) {
  try { cache = JSON.parse(await readFile(cacheFile, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') console.warn('Local sync cache could not be read; syncing all eligible notes.'); }
}

async function saveCache() {
  await mkdir(cacheDirectory, { recursive: true });
  const temporaryFile = `${cacheFile}.tmp`;
  await writeFile(temporaryFile, JSON.stringify(cache), 'utf8');
  await rename(temporaryFile, cacheFile);
}

async function sendBatch() {
  if (!notes.length) return;
  const sentNotes = notes;
  const body = JSON.stringify({ notes: sentNotes });
  const response = await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`Batch ${batches + 1} failed: HTTP ${response.status}`, data.error || '');
    process.exit(1);
  }
  batches++;
  uploaded += sentNotes.length;
  console.log(`Batch ${batches}: +${data.created} new, ~${data.updated} updated, =${data.unchanged} unchanged`);
  notes = [];
  for (const note of sentNotes) {
    const cacheKey = createHash('sha256').update(note.path).digest('hex');
    cache[cacheKey] = note.contentHash;
  }
  await saveCache();
}

for (const file of files) {
  const info = await stat(file);
  if (info.size > maxFileBytes) { console.warn(`Skip (>500 KB): ${relative(vault,file)}`); skipped++; continue; }
  const content = await readFile(file, 'utf8');
  const path = relative(vault, file).split(sep).join('/');
  const title = content.match(/^\s*#\s+(.+)$/m)?.[1]?.trim() || path.split('/').pop().replace(/\.md$/i, '').replace(/[_-]+/g, ' ');
  // Hash is computed locally for a stable audit trail; the server independently hashes the body.
  const contentHash = createHash('sha256').update(content).digest('hex');
  const cacheKey = createHash('sha256').update(path).digest('hex');
  if (!force && cache[cacheKey] === contentHash) {
    unchangedSkipped++;
    continue;
  }
  const note = { path, title, content, modifiedAt: info.mtime.toISOString(), contentHash };
  const candidate = JSON.stringify({ notes: [...notes, note] });
  if (notes.length && (notes.length >= maxBatchNotes || Buffer.byteLength(candidate) > maxBatchBytes)) await sendBatch();
  notes.push(note);
}
await sendBatch();
console.log(`Sync complete: ${uploaded} notes sent in ${batches} batches; ${unchangedSkipped} unchanged skipped locally; ${skipped} oversized files skipped.`);
console.log('Safety: this script never deletes remote notes and never uploads attachments.');
