import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { calcular, unColor } from '../print-agent/bin/cotizar.mjs';
import { cotizacionesRouter, solicitudService } from '../server/cotizaciones.mjs';
import { PeyDb } from '../server/pey-db.mjs';

const rates = JSON.parse(readFileSync(new URL('../print-agent/tarifas.ejemplo.json', import.meta.url), 'utf8'));
const silent = { log() {}, warn() {}, error() {} };

test('una tarifa faltante o inválida da error y no un precio NaN', () => {
  const info = { gramos: 10, segundos: 600 };
  const { merma, ...missing } = rates;
  assert.throws(() => calcular(info, missing), /merma/);
  assert.throws(() => calcular(info, { ...rates, kwh: '3' }), /kwh/);
  assert.throws(() => calcular(info, { ...rates, redondeo: 0 }), /redondeo/);
});

test('un .3mf con enlaces simbólicos se rechaza sin tocar el archivo de fuera', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hard-'));
  try {
    const outside = join(dir, 'outside.txt');
    writeFileSync(outside, 'intact paint_color="1"');
    symlinkSync('../outside.txt', join(dir, 'x.model'));
    execFileSync('zip', ['-q', '-y', 'bad.3mf', 'x.model'], { cwd: dir });
    await assert.rejects(unColor(join(dir, 'bad.3mf'), dir), /enlaces|unzip/);
    assert.equal(readFileSync(outside, 'utf8'), 'intact paint_color="1"');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('aprobar sobre un desglose viejo no envía el precio; la página trae un script válido', async () => {
  const db = new PeyDb(':memory:');
  const sent = [];
  const notify = async (aviso) => void sent.push(aviso);
  solicitudService({ db: () => db, notify: async () => {}, ownerKey: 'k', ownerRef: 'wa:1', publicUrl: 'https://ejemplo.mx', log: silent })({ ghostyRef: 'wa:2', descripcion: 'figura' });
  const [{ id }] = db.cotizacionesTodas();
  db.actualizarCotizacion(id, { estado: 'por_aprobar', resultado: JSON.stringify({ precio: 900, altoCm: 10, colores: 1 }) });
  const server = express().use(cotizacionesRouter({ db: () => db, notify, ownerKey: 'k', log: silent })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const approve = (visto) => fetch(`${base}/api/cotizaciones/${id}/aprobar`, { method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: JSON.stringify({ precio: 900, visto }) });
  try {
    assert.equal((await approve('600|10|1')).status, 409);
    assert.equal(sent.length, 0);
    assert.equal((await approve('900|10|1')).status, 200);
    assert.equal(sent.length, 1);
    const html = await (await fetch(`${base}/cotizaciones`)).text();
    const script = /<script[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
    assert.ok(script, `la página no llegó: ${html.slice(0, 80)}`);
    new Function(script);
  } finally { server.closeAllConnections(); server.close(); }
});
