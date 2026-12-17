import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import test from 'node:test';
import express from 'express';
import { calcular, parseSliceInfo } from '../print-agent/bin/cotizar.mjs';
import { cotizacionesRouter, solicitudService } from '../server/cotizaciones.mjs';
import { pedidosMcpRouter } from '../server/pedidos-mcp.mjs';
import { crearServidor } from '../print-agent/bin/servidor-cotizar.mjs';
import { PeyDb } from '../server/pey-db.mjs';

const KEY = 'llave-dueno';
const silent = { log() {}, warn() {}, error() {} };
const RESULT = { altoCm: 15, colores: 2, gramos: 114, horas: 7, costos: { material: 100, luz: 10, maquina: 700, mano_obra: 100 }, costo: 910, precio: 1370 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function setup() {
  const db = new PeyDb(':memory:');
  const sent = [];
  const notify = async (aviso) => void sent.push(aviso);
  const solicitar = solicitudService({ db: () => db, notify, ownerKey: KEY, ownerRef: 'wa:1', publicUrl: 'https://ejemplo.mx', log: silent });
  const server = await listen(express().use(cotizacionesRouter({ db: () => db, notify, laminar: async () => RESULT, ownerKey: KEY, log: silent })));
  const { port } = server.address();
  const req = (path, { json, body } = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': json ? 'application/json' : 'application/octet-stream' },
      body: json ? JSON.stringify(json) : body,
    });
  // Petición cuyo cuerpo se queda a medias hasta llamar a finish(): un celular con mala señal.
  const slow = (path, type, first, rest) => {
    const r = request({ port, host: '127.0.0.1', method: 'POST', path, headers: { authorization: `Bearer ${KEY}`, 'content-type': type } });
    const status = new Promise((resolve) => r.on('response', (res) => { res.resume(); resolve(res.statusCode); }));
    r.write(first);
    return { finish: () => { r.end(rest); return status; } };
  };
  solicitar({ ghostyRef: 'wa:52155', descripcion: 'figura' });
  const [{ id }] = db.cotizacionesTodas();
  const state = () => db.cotizacionesTodas()[0];
  const slice = async () => { await req(`/api/cotizaciones/${id}/modelo?tipo=stl`, { body: 'x' }); await sleep(20); };
  const prices = () => sent.filter((a) => a.aviso.tipo === 'cotizacion').map((a) => a.aviso.precio);
  return { id, req, slow, state, slice, prices, close: () => { server.closeAllConnections(); server.close(); } };
}

test('una subida lenta no revive una solicitud ya descartada', async () => {
  const t = await setup();
  try {
    const upload = t.slow(`/api/cotizaciones/${t.id}/modelo?tipo=stl`, 'application/octet-stream', 'a', 'b');
    await sleep(30);
    assert.equal((await t.req(`/api/cotizaciones/${t.id}/descartar`)).status, 200);
    const status = await upload.finish();
    await sleep(20);
    assert.equal(t.state().estado, 'descartada', `la subida respondió ${status}`);
  } finally { t.close(); }
});

test('una subida lenta no reabre una cotización ya enviada al cliente', async () => {
  const t = await setup();
  try {
    await t.slice();
    const upload = t.slow(`/api/cotizaciones/${t.id}/modelo?tipo=stl`, 'application/octet-stream', 'a', 'b');
    await sleep(30);
    assert.equal((await t.req(`/api/cotizaciones/${t.id}/aprobar`, { json: { precio: 300 } })).status, 200);
    const status = await upload.finish();
    await sleep(20);
    assert.equal(t.state().estado, 'enviada', `la subida respondió ${status}`);
  } finally { t.close(); }
});

test('dos aprobaciones cruzadas no mandan dos precios al cliente', async () => {
  const t = await setup();
  try {
    await t.slice();
    const late = t.slow(`/api/cotizaciones/${t.id}/aprobar`, 'application/json', '{"precio":', '900}');
    await sleep(30);
    await t.req(`/api/cotizaciones/${t.id}/aprobar`, { json: { precio: 300 } });
    await late.finish();
    assert.deepEqual(t.prices(), [300]);
  } finally { t.close(); }
});

test('una aprobación lenta no envía una solicitud ya descartada', async () => {
  const t = await setup();
  try {
    await t.slice();
    const late = t.slow(`/api/cotizaciones/${t.id}/aprobar`, 'application/json', '{"precio":', '900}');
    await sleep(30);
    await t.req(`/api/cotizaciones/${t.id}/descartar`);
    await late.finish();
    assert.deepEqual(t.prices(), []);
    assert.equal(t.state().estado, 'descartada');
  } finally { t.close(); }
});

// Recorte de la salida real de Bambu Studio 02.09 con un .3mf de dos placas (--slice 0).
const plate = (n) => `<plate><metadata key="index" value="${n}"/><metadata key="prediction" value="9297"/><metadata key="weight" value="118.67"/><filament id="1" type="PLA" color="#00AE42" used_m="39.16" used_g="118.67"/></plate>`;

test('el precio suma tiempo y gramos de todas las placas', () => {
  const info = parseSliceInfo(`<config>${plate(1)}${plate(2)}</config>`);
  assert.equal(info.segundos, 18594);
  assert.ok(Math.abs(info.gramos - 237.34) < 0.01, `gramos: ${info.gramos}`);
  const rates = JSON.parse(readFileSync(new URL('../print-agent/tarifas.ejemplo.json', import.meta.url), 'utf8'));
  assert.equal(calcular(info, rates).precio, 1290);
});

test('el mismo filamento en dos placas cuenta como un color', () => {
  assert.equal(parseSliceInfo(`<config>${plate(1)}${plate(2)}</config>`).filamentos.length, 1);
});

test('una petición con ruta mal formada no tumba el cotizador', async () => {
  const code = `import('./print-agent/bin/servidor-cotizar.mjs').then(({ crearServidor }) => { const s = crearServidor({ token: 't' }).listen(0, '127.0.0.1', () => console.log(s.address().port)); });`;
  const child = spawn(process.execPath, ['-e', code], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  try {
    const [out] = await once(child.stdout, 'data');
    const r = request({ host: '127.0.0.1', port: Number(out), path: '//[', headers: { authorization: 'Bearer t' } });
    r.on('error', () => {});
    r.on('response', (res) => res.resume());
    r.end();
    await sleep(500);
    assert.equal(child.exitCode, null, stderr.split('\n').find((l) => /Error/.test(l)));
  } finally { child.kill(); }
});

test('el MCP aguanta argumentos raros de solicitar_cotizacion y nunca devuelve precio', async () => {
  const db = new PeyDb(':memory:');
  const solicitar = solicitudService({ db: () => db, notify: async () => { throw new Error('caído'); }, ownerKey: KEY, ownerRef: 'wa:1', publicUrl: 'https://ejemplo.mx', log: silent });
  const server = await listen(express().use(pedidosMcpRouter({ db: () => db, token: 't', log: silent, solicitar })));
  try {
    const odd = [null, [], 'x', {}, { ghostyRef: {}, descripcion: [] }, { ghostyRef: 'wa:2', descripcion: 'a'.repeat(50_000) }, { ghostyRef: 'wa:2', descripcion: 'a', altoCm: '15' }, { ghostyRef: 'wa:2', descripcion: 'a', altoCm: 1e308 }, { ghostyRef: 'wa:2', descripcion: '"><script>', unColor: 'si', precio: 1 }];
    for (const args of odd) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'solicitar_cotizacion', arguments: args } }) });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.doesNotMatch(text, /"precio"|MXN|\$\d/);
    }
  } finally { server.close(); }
});

test('la documentación lista las variables nuevas del cotizador', () => {
  const docs = ['docs/mcp-pedidos.md', 'docs/ghosty-lite-instabox.md', '.env.example'].map((f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).join('\n');
  const missing = ['COTIZAR_URL', 'COTIZAR_TOKEN', 'COTIZAR_PORT', 'COTIZAR_TARIFAS', 'COTIZAR_PROCESS', 'COTIZAR_FILAMENT'].filter((v) => !docs.includes(v));
  assert.deepEqual(missing, []);
});

// git check-ignore responde con código 1 (excepción) si la ruta NO está ignorada.
const ignored = (path) => {
  try { execFileSync('git', ['check-ignore', '--no-index', '-q', path], { cwd: new URL('..', import.meta.url) }); return true; }
  catch { return false; }
};

test('.gitignore deja fuera las tarifas reales sin romper la regla que ya había', () => {
  assert.equal(ignored('print-agent/tarifas.json'), true, 'tarifas.json');
  assert.equal(ignored('ghosty-probe.md'), true, 'la regla ghosty-*.md dejó de aplicar');
});

test('peticiones mal formadas, cortadas o enormes no tumban el cotizador ni le agotan la cola', async () => {
  const server = crearServidor({ token: 't', maxBytes: 1000, laminar: async () => ({ precio: 1 }) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const call = (path, body, headers = { authorization: 'Bearer t' }) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body });
  const uuid = '00000000-0000-4000-8000-000000000000';
  try {
    assert.equal((await call('/cotizar?tipo=stl', 'x', {})).status, 401);
    for (const path of ['/cotizar', '/cotizar?tipo=exe', '/cotizar?tipo=stl&alto=-1', '/cotizar?tipo=stl&alto=abc', '/parte?subida=../x&n=0', `/parte?subida=${uuid}&n=-1`, `/parte?subida=${uuid}&n=99999`, `/cotizar?tipo=stl&subida=${uuid}&partes=0`, `/cotizar?tipo=stl&subida=${uuid}&partes=5`]) {
      assert.equal((await call(path, 'x')).status, 400, path);
    }
    assert.equal((await call('/cotizar?tipo=stl', 'x'.repeat(5000))).status, 413);
    assert.equal((await call(`/parte?subida=${uuid}&n=0`, 'x'.repeat(5000))).status, 413);
    for (let i = 0; i < 6; i++) {
      const r = request({ host: '127.0.0.1', port, method: 'POST', path: '/cotizar?tipo=stl', headers: { authorization: 'Bearer t', 'content-length': 500 } });
      r.on('error', () => {});
      r.write('a');
      await sleep(20);
      r.destroy();
      await sleep(20);
    }
    assert.equal((await call('/cotizar?tipo=stl', 'x')).status, 202);
  } finally { server.closeAllConnections(); server.close(); }
});

test('ids, parámetros y precios raros no cambian nada ni mandan avisos', async () => {
  const t = await setup();
  try {
    for (const q of ['', '?tipo=exe', '?tipo=stl&tipo=3mf', '?tipo=stl&alto=-1', '?tipo=stl&alto=1e999']) {
      assert.equal((await t.req(`/api/cotizaciones/${t.id}/modelo${q}`, { body: 'x' })).status, 400, q);
    }
    assert.equal((await t.req(`/api/cotizaciones/${t.id}/modelo?tipo=stl`, { body: '' })).status, 415);
    for (const id of ['x', '__proto__', '%00', 'a'.repeat(5000)]) {
      assert.equal((await t.req(`/api/cotizaciones/${id}/descartar`)).status, 404, id.slice(0, 20));
    }
    await t.slice();
    for (const precio of [null, 0, -5, 1.5, '300', 1e9, [300], {}]) {
      assert.equal((await t.req(`/api/cotizaciones/${t.id}/aprobar`, { json: { precio } })).status, 400, JSON.stringify(precio));
    }
    assert.equal((await t.req(`/api/cotizaciones/${t.id}/aprobar`, { body: '{"precio":300}' })).status, 400);
    assert.deepEqual(t.prices(), []);
    assert.equal(t.state().estado, 'por_aprobar');
  } finally { t.close(); }
});
