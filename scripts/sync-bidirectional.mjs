#!/usr/bin/env node
import { lstat, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

const base = process.env.KNOWLEDGE_URL?.replace(/\/$/, '');
const token = process.env.KNOWLEDGE_API_TOKEN;
const args = process.argv.slice(2);
const force = args.includes('--force');
const vault = resolve(args.find(arg => arg !== '--force') || '.');
const reservedRoot = 'Akatuki Knowledge';
const telegramRoot = `${reservedRoot}/Telegram`;
const conflictRoot = `${reservedRoot}/Conflicts`;
const archiveRoot = `${reservedRoot}/Archive`;
const maxFileBytes = 500_000;
const maxBatchBytes = 900_000;
const maxBatchNotes = 10;
const skipDirs = new Set(['.obsidian', '.git', '.trash', 'node_modules', '.stversions']);
const stateDirectory = resolve(process.env.LOCALAPPDATA || homedir(), 'AkatukiKnowledge');
const vaultKey = sha256(vault.toLowerCase()).slice(0, 20);
const stateFile = resolve(stateDirectory, `bidirectional-state-${vaultKey}.json`);

if (!base || !token) {
  console.error('Set KNOWLEDGE_URL and KNOWLEDGE_API_TOKEN before running sync.');
  process.exit(2);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function apiJson(path, options = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers
    }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`API ${path} failed: HTTP ${response.status} ${data.error || ''}`);
  return data;
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.isDirectory()) continue;
    if (entry.isDirectory() && skipDirs.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory() && resolve(dir) === vault && entry.name.toLowerCase() === reservedRoot.toLowerCase()) continue;
    if (entry.isDirectory()) files.push(...await walk(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) files.push(full);
  }
  return files;
}

async function safeVaultPath(path, allowReserved = false) {
  if (typeof path !== 'string' || !path.trim()) throw new Error('Remote note has an empty path.');
  const normalized = path.replaceAll('\\', '/');
  const segments = normalized.split('/');
  if (normalized.startsWith('/') || segments.includes('..') || segments.includes('') || !/\.md$/i.test(normalized)) {
    throw new Error(`Refusing unsafe Markdown path from Worker: ${path}`);
  }
  if (!allowReserved && segments[0].toLowerCase() === reservedRoot.toLowerCase()) throw new Error('Remote note uses the reserved Akatuki Knowledge folder.');
  const full = resolve(vault, ...segments);
  if (!full.toLowerCase().startsWith(`${vault}${sep}`.toLowerCase())) throw new Error(`Remote note path escapes the Vault: ${path}`);
  let current = vault;
  for (const segment of segments) {
    current = resolve(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error(`Refusing to write through a symbolic link in the Vault: ${path}`);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
  return full;
}

function telegramPath(id, title = 'Telegram note') {
  const slug = title.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^[-. ]+|[-. ]+$/g, '').slice(0, 64) || 'Telegram-note';
  return `${telegramRoot}/${slug}-${sha256(id).slice(0, 16)}.md`;
}

function conflictPath(id, contentHash) {
  return `${conflictRoot}/${sha256(id).slice(0, 24)}-${contentHash.slice(0, 12)}.remote.md`;
}

function archivePath(note) {
  const sourceFolder = note.source === 'telegram' ? 'Telegram' : 'Obsidian';
  return `${archiveRoot}/${sourceFolder}/${sha256(note.id).slice(0, 20)}-${note.contentHash.slice(0, 12)}.md`;
}

async function saveState() {
  await mkdir(stateDirectory, { recursive: true });
  const temporary = `${stateFile}.tmp`;
  await writeFile(temporary, JSON.stringify(state), 'utf8');
  await rename(temporary, stateFile);
}

async function getManifest() {
  const notes = [];
  let cursor = '';
  while (true) {
    const query = new URLSearchParams({ limit: '500' });
    if (cursor) query.set('cursor', cursor);
    const page = await apiJson(`/api/sync/manifest?${query}`);
    notes.push(...page.notes);
    if (!page.nextCursor) return notes;
    cursor = page.nextCursor;
  }
}

async function getRemoteContent(ids) {
  const result = await apiJson('/api/sync/export', { method: 'POST', body: JSON.stringify({ ids }) });
  return result.notes;
}

async function writeFileSafely(path, content, expectedHash) {
  const target = await safeVaultPath(path, path.startsWith(`${reservedRoot}/`));
  let exists = false;
  let currentHash = null;
  try {
    const current = await readFile(target, 'utf8');
    exists = true;
    currentHash = sha256(current);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (exists && currentHash !== expectedHash) return false;
  if (!exists && expectedHash !== null) return false;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
  return true;
}

async function saveConflict(note, content) {
  const rel = conflictPath(note.id, note.contentHash);
  const target = await safeVaultPath(rel, true);
  try {
    const existing = await readFile(target, 'utf8');
    if (sha256(existing) === note.contentHash) return rel;
    throw new Error(`Conflict file already exists with different content: ${rel}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
  return rel;
}

let state = { version: 1, notes: {} };
try {
  state = JSON.parse(await readFile(stateFile, 'utf8'));
  if (!state || typeof state !== 'object' || !state.notes || typeof state.notes !== 'object') throw new Error('Invalid state file');
} catch (error) {
  if (error.code !== 'ENOENT') console.warn('Sync state could not be read; divergent notes will be preserved as conflicts.');
}

const remoteNotes = await getManifest();
const archivedRemoteNotes = remoteNotes.filter(note => note.archivedAt);
const activeRemoteNotes = remoteNotes.filter(note => !note.archivedAt);
const remoteById = new Map(activeRemoteNotes.map(note => [note.id, note]));
const files = (await walk(vault)).sort();
const localByPath = new Map();
let oversized = 0;
for (const file of files) {
  const info = await stat(file);
  if (info.size > maxFileBytes) {
    console.warn(`Skip (>500 KB): ${relative(vault, file)}`);
    oversized++;
    continue;
  }
  const content = await readFile(file, 'utf8');
  const path = relative(vault, file).split(sep).join('/').normalize('NFC');
  const title = content.match(/^\s*#\s+(.+)$/m)?.[1]?.trim() || path.split('/').pop().replace(/\.md$/i, '').replace(/[_-]+/g, ' ');
  localByPath.set(path, { path, title, content, contentHash: sha256(content), modifiedAt: info.mtime.toISOString() });
}

let uploaded = 0;
let downloaded = 0;
let unchanged = 0;
let conflicts = 0;
let archived = 0;
const obsidianUploads = [];
const telegramCorrections = [];
const remoteActions = [];
const seenRemoteIds = new Set();
const archivedSourcePaths = new Set();
const archivedToProcess = [];
for (const note of archivedRemoteNotes) {
  const previous = state.notes[note.id];
  const sourcePath = note.source === 'obsidian' ? note.path : (previous?.path || telegramPath(note.id, note.title));
  if (sourcePath) archivedSourcePaths.add(sourcePath);
  if (previous?.archivedAt && previous.remoteHash === note.contentHash && previous.archivePath) {
    try {
      const existingArchive = await readFile(await safeVaultPath(previous.archivePath, true), 'utf8');
      if (sha256(existingArchive) === note.contentHash) {
        if (sourcePath) {
          try {
            const recreated = await readFile(await safeVaultPath(sourcePath), 'utf8');
            if (sha256(recreated) !== note.contentHash) {
              await saveConflict({ ...note, contentHash: sha256(recreated) }, recreated);
              conflicts++;
              console.warn(`A local file reappeared at archived path ${sourcePath}; its changed content was preserved as a conflict.`);
            }
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        continue;
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  archivedToProcess.push(note);
}
const archivedContentById = new Map();
for (let i = 0; i < archivedToProcess.length; i += 20) {
  const batch = await getRemoteContent(archivedToProcess.slice(i, i + 20).map(note => note.id));
  for (const note of batch) archivedContentById.set(note.id, note);
}

for (const note of archivedToProcess) {
  const previous = state.notes[note.id];
  const sourcePath = note.source === 'obsidian' ? note.path : (previous?.path || telegramPath(note.id, note.title));

  let localContent = null;
  let localHash = null;
  if (sourcePath) {
    const source = await safeVaultPath(sourcePath);
    try {
      localContent = await readFile(source, 'utf8');
      localHash = sha256(localContent);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const remote = archivedContentById.get(note.id);
  if (!remote || sha256(remote.content) !== remote.contentHash || remote.contentHash !== note.contentHash) throw new Error(`Archived remote content hash mismatch for ${note.id}`);
  const archiveRel = archivePath(note);
  const archiveFile = await safeVaultPath(archiveRel, true);
  let archiveExists = false;
  try {
    const archivedContent = await readFile(archiveFile, 'utf8');
    archiveExists = true;
    if (sha256(archivedContent) !== note.contentHash) throw new Error(`Archive path already contains different content: ${archiveRel}`);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }

  if (localContent !== null && localHash !== note.contentHash) {
    await saveConflict({ ...note, contentHash: localHash }, localContent);
    conflicts++;
    console.warn(`Vault copy changed after archive; preserved it as a conflict and kept the archived D1 copy.`);
  }
  if (!archiveExists) {
    if (localContent !== null && localHash === note.contentHash && sourcePath) {
      const source = await safeVaultPath(sourcePath);
      const stillCurrent = await readFile(source, 'utf8');
      if (sha256(stillCurrent) !== localHash) throw new Error(`Vault note changed while archiving: ${sourcePath}`);
      await mkdir(dirname(archiveFile), { recursive: true });
      await rename(source, archiveFile);
    } else {
      await mkdir(dirname(archiveFile), { recursive: true });
      await writeFile(archiveFile, remote.content, 'utf8');
    }
  }
  state.notes[note.id] = { source: note.source, path: sourcePath, archivePath: archiveRel, localHash, remoteHash: note.contentHash, archivedAt: note.archivedAt };
  archived++;
  await saveState();
}

function queueRemoteAction(note, path, action, expectedLocalHash) {
  remoteActions.push({ note, path, action, expectedLocalHash });
}

function decide(localHash, remoteHash, previous) {
  if (localHash === remoteHash) return 'same';
  if (!previous || typeof previous.localHash !== 'string' || typeof previous.remoteHash !== 'string') return 'conflict';
  const localChanged = localHash !== previous.localHash;
  const remoteChanged = remoteHash !== previous.remoteHash;
  if (localChanged && !remoteChanged) return 'local';
  if (!localChanged && remoteChanged) return 'remote';
  if (!localChanged && !remoteChanged) return 'stable-conflict';
  return 'conflict';
}

for (const [path, local] of localByPath) {
  if (archivedSourcePaths.has(path)) continue;
  const remote = remoteById.get(path);
  const previous = state.notes[path];
  if (!remote) {
    obsidianUploads.push(local);
    continue;
  }
  seenRemoteIds.add(remote.id);
  const action = force && remote.contentHash === local.contentHash ? 'local' : decide(local.contentHash, remote.contentHash, previous);
  if (action === 'same') {
    state.notes[remote.id] = { source: 'obsidian', path, localHash: local.contentHash, remoteHash: remote.contentHash };
    unchanged++;
  } else if (action === 'stable-conflict') {
    unchanged++;
  } else if (action === 'local') {
    obsidianUploads.push(local);
  } else {
    queueRemoteAction(remote, path, action, local.contentHash);
  }
}

for (const remote of activeRemoteNotes) {
  if (seenRemoteIds.has(remote.id)) continue;
  if (remote.source === 'obsidian') {
    const path = remote.path;
    const previous = state.notes[remote.id];
    if (previous) {
      if (previous.archivedAt) {
        queueRemoteAction(remote, previous.path || path, 'new-remote', null);
        continue;
      }
      if (remote.contentHash !== previous.remoteHash) queueRemoteAction(remote, path, 'missing-local-conflict', null);
      else state.notes[remote.id] = { ...previous, remoteHash: remote.contentHash };
      continue;
    }
    queueRemoteAction(remote, path, 'new-remote', null);
    continue;
  }

  const previous = state.notes[remote.id];
  const path = previous?.path || telegramPath(remote.id, remote.title);
  const fullPath = await safeVaultPath(path, path.startsWith(`${reservedRoot}/`));
  let localContent = null;
  try { localContent = await readFile(fullPath, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (localContent === null) {
    if (previous) {
      if (previous.archivedAt) {
        queueRemoteAction(remote, path, 'new-remote', null);
        continue;
      }
      if (remote.contentHash !== previous.remoteHash) queueRemoteAction(remote, path, 'missing-local-conflict', null);
      else state.notes[remote.id] = { ...previous, remoteHash: remote.contentHash };
    } else {
      queueRemoteAction(remote, path, 'new-remote', null);
    }
    continue;
  }
  if (Buffer.byteLength(localContent) > maxFileBytes) {
    console.warn(`Skip (>500 KB): ${path}`);
    oversized++;
    continue;
  }
  const localHash = sha256(localContent);
  const action = force && remote.contentHash === localHash ? 'local' : decide(localHash, remote.contentHash, previous);
  if (action === 'same') {
    state.notes[remote.id] = { source: 'telegram', path, localHash, remoteHash: remote.contentHash };
    unchanged++;
  } else if (action === 'stable-conflict') {
    unchanged++;
  } else if (action === 'local') {
    telegramCorrections.push({ remote, path, content: localContent, contentHash: localHash });
  } else {
    queueRemoteAction(remote, path, action, localHash);
  }
}

async function sendObsidianUploads() {
  let batch = [];
  async function flush() {
    if (!batch.length) return;
    const response = await apiJson('/api/sync', { method: 'POST', body: JSON.stringify({ notes: batch }) });
    for (const note of batch) state.notes[note.path] = { source: 'obsidian', path: note.path, localHash: note.contentHash, remoteHash: note.contentHash };
    uploaded += batch.length;
    console.log(`Obsidian → Knowledge: +${response.created} new, ~${response.updated} updated, =${response.unchanged} unchanged`);
    batch = [];
    await saveState();
  }
  for (const note of obsidianUploads) {
    const candidate = JSON.stringify({ notes: [...batch, note] });
    if (batch.length && (batch.length >= maxBatchNotes || Buffer.byteLength(candidate) > maxBatchBytes)) await flush();
    batch.push(note);
  }
  await flush();
}

await sendObsidianUploads();

for (const item of telegramCorrections) {
  await apiJson(`/api/notes/${encodeURIComponent(item.remote.id)}/correction`, {
    method: 'POST', body: JSON.stringify({ title: item.content.match(/^\s*#\s+(.+)$/m)?.[1]?.trim() || item.remote.title, content: item.content })
  });
  state.notes[item.remote.id] = { source: 'telegram', path: item.path, localHash: item.contentHash, remoteHash: item.contentHash };
  uploaded++;
  await saveState();
}

for (let i = 0; i < remoteActions.length; i += 20) {
  const actions = remoteActions.slice(i, i + 20);
  const contentNotes = await getRemoteContent(actions.map(action => action.note.id));
  const contentById = new Map(contentNotes.map(note => [note.id, note]));
  for (const action of actions) {
    const note = contentById.get(action.note.id);
    if (!note || sha256(note.content) !== note.contentHash) throw new Error(`Remote content hash mismatch for ${action.note.id}`);
    if (action.action === 'conflict' || action.action === 'missing-local-conflict') {
      const conflictFile = await saveConflict(note, note.content);
      conflicts++;
      console.warn(`Conflict preserved at ${conflictFile}; existing Vault note was kept.`);
      state.notes[note.id] = { source: note.source, path: action.path, localHash: action.expectedLocalHash, remoteHash: note.contentHash };
    } else {
      const wrote = await writeFileSafely(action.path, note.content, action.expectedLocalHash);
      if (wrote) {
        downloaded++;
        state.notes[note.id] = { source: note.source, path: action.path, localHash: note.contentHash, remoteHash: note.contentHash };
      } else {
        const conflictFile = await saveConflict(note, note.content);
        conflicts++;
        console.warn(`Vault changed during sync; remote copy preserved at ${conflictFile}.`);
        state.notes[note.id] = { source: note.source, path: action.path, localHash: action.expectedLocalHash, remoteHash: note.contentHash };
      }
    }
    await saveState();
  }
}

await saveState();
console.log(`Bidirectional sync complete: ${uploaded} sent, ${downloaded} written to Vault, ${unchanged} unchanged, ${archived} archived, ${conflicts} conflicts preserved, ${oversized} oversized skipped.`);
console.log(`Telegram notes are exported under "${telegramRoot}". Archived notes are retained under "${archiveRoot}".`);
