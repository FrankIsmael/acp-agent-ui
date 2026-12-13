// Revisión #31: contrasta docs/ORIGINALIDAD.md contra el repo y su historial.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const doc = read('docs/ORIGINALIDAD.md');

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const CUTOFF = 'd5b8677';
// En un clon superficial (CI) no hay historial: esas pruebas se saltan.
const hasHistory = (() => {
  try {
    git('rev-parse', `${CUTOFF}^`);
    return true;
  } catch {
    return false;
  }
})();
const needsHistory = { skip: hasHistory ? false : 'sin historial de git' };

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LICENSE_ID = /\b(MIT|Apache-2\.0|ISC|BSD-[23]-Clause|0BSD|Unlicense|MPL-2\.0|[AL]?GPL-[23]\.\d(-only|-or-later)?)\b/;

test('el README enlaza el documento y los enlaces relativos existen', () => {
  assert.match(read('README.md'), /\]\(docs\/ORIGINALIDAD\.md\)/);
  for (const [, target] of doc.matchAll(/\]\((?!https?:)([^)#]+)/g)) {
    assert.ok(existsSync(resolve(root, 'docs', target)), `enlace roto: ${target}`);
  }
});

test('los commits citados existen y el corte es correcto', needsHistory, () => {
  for (const [, hash] of doc.matchAll(/`([0-9a-f]{7,40})`/g)) {
    assert.doesNotThrow(() => git('cat-file', '-e', `${hash}^{commit}`), `no existe ${hash}`);
  }
  assert.equal(git('rev-parse', '--short=7', `${CUTOFF}^`).trim(), 'd5f399a');
});

test('cada dependencia directa nombrada declara su licencia', () => {
  const names = [
    ...Object.keys(JSON.parse(read('package.json')).dependencies),
    ...Object.keys(JSON.parse(read('print-agent/package.json')).dependencies),
  ];
  const lines = doc.split('\n');
  const missing = names.filter((name) => {
    const alias = name.startsWith('@radix-ui/') ? `(${escapeRegex(name)}|@radix-ui/\\*)` : escapeRegex(name);
    const tableRow = lines.some((line) => line.startsWith('|') && new RegExp(`\`${alias}\``).test(line) && LICENSE_ID.test(line));
    const inline = new RegExp(`\`${alias}\`\\s*\\(${LICENSE_ID.source}`).test(doc);
    return !tableRow && !inline;
  });
  assert.deepEqual(missing, [], `sin licencia: ${missing.join(', ')}`);
});

test('las fuentes propietarias y servicios externos que usa la app están declarados', () => {
  const missing = [];
  if (/CashSans/.test(read('app/app.css')) && !/Cash ?Sans/i.test(doc)) missing.push('Cash Sans (app/app.css)');
  if (/routes\.googleapis\.com/.test(read('app/components/MapCard.tsx')) && !/Google Maps/i.test(doc)) {
    missing.push('Google Maps (app/components/MapCard.tsx)');
  }
  assert.deepEqual(missing, []);
});

test('los modelos de IA que declaran los commits aparecen en el documento', needsHistory, () => {
  const trailers = git('log', '--format=%(trailers:key=Co-Authored-By,valueonly)', 'HEAD');
  const models = new Set([...trailers.matchAll(/Claude (Opus|Sonnet|Haiku|Fable) \d+(\.\d+)?/g)].map((match) => match[0]));
  const missing = [...models].filter((model) => !new RegExp(`${escapeRegex(model)}(?![.\\d])`).test(doc));
  assert.deepEqual(missing, [], `modelos sin declarar: ${missing.join(', ')}`);
});

test('la licencia del repo excluye el código y el material de terceros', { skip: existsSync(resolve(root, 'LICENSE')) ? false : 'sin LICENSE' }, () => {
  const licensing = `${read('LICENSE')}\n${doc.split('## Derechos de uso y licencias')[1] ?? ''}`;
  assert.match(licensing, /no (cubre|aplica|se extiende)|excluy|excepto|salvo|except|does not (cover|apply)/i);
});
