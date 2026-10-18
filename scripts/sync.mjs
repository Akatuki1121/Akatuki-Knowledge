#!/usr/bin/env node
import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';

const base = process.env.KNOWLEDGE_URL?.replace(/\/$/, '');
const token = process.env.KNOWLEDGE_API_TOKEN;
const vault = resolve(process.argv[2] || '.');
const batchSize = 10;
const maxFileBytes = 100_000;
const skipDirs = new Set(['.obsidian', '.git', '.trash', 'node_modules', '.stversions']);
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
for (let i = 0; i < files.length; i += batchSize) {
  const chunk = files.slice(i, i + batchSize);
  const notes = [];
  for (const file of chunk) {
    const info = await stat(file);
    if (info.size > maxFileBytes) { console.warn(`Skip (>100 KB): ${relative(vault,file)}`); skipped++; continue; }
    const content = await readFile(file, 'utf8');
    const path = relative(vault, file).split(sep).join('/');
    const title = content.match(/^\s*#\s+(.+)$/m)?.[1]?.trim() || path.split('/').pop().replace(/\.md$/i, '').replace(/[_-]+/g, ' ');
    // Hash is computed locally for a stable audit trail; the server independently hashes the body.
    const contentHash = createHash('sha256').update(content).digest('hex');
    notes.push({ path, title, content, modifiedAt: info.mtime.toISOString(), contentHash });
  }
  if (!notes.length) continue;
  const response = await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ notes })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`Batch ${batches + 1} failed: HTTP ${response.status}`, data.error || '');
    process.exit(1);
  }
  batches++;
  uploaded += notes.length;
  console.log(`Batch ${batches}: +${data.created} new, ~${data.updated} updated, =${data.unchanged} unchanged`);
}
console.log(`Sync complete: ${uploaded} notes sent in ${batches} batches; ${skipped} oversized files skipped.`);
console.log('Safety: this script never deletes remote notes and never uploads attachments.');
