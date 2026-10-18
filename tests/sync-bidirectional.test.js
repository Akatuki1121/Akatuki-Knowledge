import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

const syncScript = resolve('scripts/sync-bidirectional.mjs');
const hash = (value) => createHash('sha256').update(value).digest('hex');

test('bidirectional sync uploads local notes, exports remote notes, preserves conflicts, and stabilizes next run', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'akatuki-bidirectional-'));
  const vault = join(root, 'vault');
  const localData = join(root, 'local-data');
  await mkdir(vault, { recursive: true });
  await mkdir(localData, { recursive: true });
  await writeFile(join(vault, 'new-local.md'), '# Local\n\nNew note.', 'utf8');
  await writeFile(join(vault, 'conflict.md'), 'Local version.', 'utf8');
  await writeFile(join(vault, 'archived.md'), '# Archived\n\nRetained note.', 'utf8');

  const contents = new Map([
    ['server.md', { id: 'server.md', path: 'server.md', title: 'Server', content: '# Server\n\nRemote note.', source: 'obsidian' }],
    ['conflict.md', { id: 'conflict.md', path: 'conflict.md', title: 'Conflict', content: 'Remote version.', source: 'obsidian' }],
    ['archived.md', { id: 'archived.md', path: 'archived.md', title: 'Archived', content: '# Archived\n\nRetained note.', source: 'obsidian', archivedAt: '2026-01-02T00:00:00.000Z' }],
    ['tg:123:7', { id: 'tg:123:7', path: null, title: 'Meeting notes', content: '# Meeting\n\nTelegram note.', source: 'telegram' }]
  ]);
  for (const note of contents.values()) note.contentHash = hash(note.content);
  const manifest = [...contents.values()].map(({ content, ...note }) => ({ ...note, updatedAt: '2026-01-01' }));
  const uploaded = [];
  let exportCalls = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (request.headers.authorization !== 'Bearer test-token') {
      response.writeHead(401).end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/sync/manifest') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ notes: manifest, nextCursor: null }));
      return;
    }
    const body = await new Promise((resolveBody, reject) => {
      let value = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => { value += chunk; });
      request.on('end', () => { try { resolveBody(JSON.parse(value)); } catch (error) { reject(error); } });
      request.on('error', reject);
    });
    if (request.method === 'POST' && url.pathname === '/api/sync/export') {
      exportCalls++;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ notes: body.ids.map((id) => contents.get(id)).filter(Boolean) }));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/sync') {
      uploaded.push(...body.notes);
      for (const note of body.notes) {
        const existing = manifest.find((item) => item.id === note.path);
        if (existing) Object.assign(existing, { title: note.title, contentHash: note.contentHash });
        else manifest.push({ id: note.path, path: note.path, title: note.title, contentHash: note.contentHash, updatedAt: new Date().toISOString(), source: 'obsidian' });
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ created: body.notes.length, updated: 0, unchanged: 0 }));
      return;
    }
    response.writeHead(404).end(JSON.stringify({ error: 'Not found' }));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => {
    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(root, { recursive: true, force: true });
  });
  const address = server.address();
  const env = { ...process.env, KNOWLEDGE_URL: `http://127.0.0.1:${address.port}`, KNOWLEDGE_API_TOKEN: 'test-token', LOCALAPPDATA: localData };

  async function runSync() {
    return await new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [syncScript, vault], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
      child.on('error', rejectRun);
      child.on('close', (code) => code === 0 ? resolveRun(output) : rejectRun(new Error(`sync failed (${code}): ${output}`)));
    });
  }

  const firstOutput = await runSync();
  assert.ok(uploaded.some((note) => note.path === 'new-local.md' && note.content.includes('New note.')));
  assert.equal(await readFile(join(vault, 'server.md'), 'utf8'), contents.get('server.md').content);
  assert.equal(await readFile(join(vault, 'conflict.md'), 'utf8'), 'Local version.');
  await assert.rejects(readFile(join(vault, 'archived.md'), 'utf8'), { code: 'ENOENT' });
  assert.ok(!uploaded.some((note) => note.path === 'archived.md'));
  assert.match(firstOutput, /Conflict preserved/);
  const telegramDir = join(vault, 'Akatuki Knowledge', 'Telegram');
  const telegramFiles = await readdir(telegramDir);
  assert.equal(telegramFiles.length, 1);
  assert.match(telegramFiles[0], /^Meeting-notes-[a-f0-9]+\.md$/);
  assert.equal(await readFile(join(telegramDir, telegramFiles[0]), 'utf8'), contents.get('tg:123:7').content);
  const conflictFiles = await readdir(join(vault, 'Akatuki Knowledge', 'Conflicts'));
  assert.equal(conflictFiles.length, 1);
  assert.equal(await readFile(join(vault, 'Akatuki Knowledge', 'Conflicts', conflictFiles[0]), 'utf8'), 'Remote version.');

  const firstExportCalls = exportCalls;
  const secondOutput = await runSync();
  assert.equal(exportCalls, firstExportCalls);
  assert.match(secondOutput, /0 conflicts preserved/);

  const archiveDirectory = join(vault, 'Akatuki Knowledge', 'Archive', 'Obsidian');
  const archivedFiles = await readdir(archiveDirectory);
  assert.equal(archivedFiles.length, 1);
  assert.equal(await readFile(join(archiveDirectory, archivedFiles[0]), 'utf8'), contents.get('archived.md').content);
  manifest.find((note) => note.id === 'archived.md').archivedAt = null;
  await runSync();
  assert.equal(await readFile(join(vault, 'archived.md'), 'utf8'), contents.get('archived.md').content);
  assert.equal(await readFile(join(archiveDirectory, archivedFiles[0]), 'utf8'), contents.get('archived.md').content);
});
