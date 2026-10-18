import { readFile, writeFile, mkdir } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const [indexSource, privacySource, html] = await Promise.all([
  readFile(new URL('src/index.js', root), 'utf8'),
  readFile(new URL('src/privacy.js', root), 'utf8'),
  readFile(new URL('public/index.html', root), 'utf8'),
]);

let worker = indexSource
  .replace('import { inspectAndRedact } from "./privacy.js";\n', '')
  .replace('import { HTML } from "./ui.js";\n', '')
  .replaceAll('HTML, { headers:', 'UI_HTML, { headers:');
if (worker.includes('import { inspectAndRedact }') || worker.includes('import { HTML }')) {
  throw new Error('Worker entry still contains a source-module import');
}
const privacy = privacySource.replace(/^export /gmu, '');
const output = `const UI_HTML = ${JSON.stringify(html)};\n${worker}\n${privacy}\n`;
await mkdir(new URL('dist/', root), { recursive: true });
await writeFile(new URL('dist/worker.js', root), output);
// Keep the Node-importable source UI in sync with the canonical public HTML.
await writeFile(new URL('src/ui.js', root), `export const HTML = ${JSON.stringify(html)};\n`);
console.log(`Built dist/worker.js (${Buffer.byteLength(output)} bytes)`);
