import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import express from 'express';
import { PeyDb } from '../server/pey-db.mjs';
import { orderEstado } from '../server/pedidos-mcp.mjs';
import { peyRouter } from '../server/pey-orders.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const html = read('server/pedido.html');
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
const hiddenAtStart = new Set([...html.matchAll(/id="([^"]+)"[^>]*\shidden\b/g)].map((m) => m[1]));
const settle = () => new Promise((r) => setImmediate(r));
const QR = 'data:image/png;base64,UVI=';
const ORDER = { orderId: 'o-1', numRef: '1234567', amount: 20, qrImage: QR, pieza: 'placa', iniciales: 'FM' };

// El <script> real de pedido.html con un DOM mínimo.
function page({ search = '', storage = {}, estado = async () => ({ status: 200, body: { status: 'pending' } }), brokenStorage = false } = {}) {
  const store = new Map(Object.entries(storage));
  const fetches = [];
  const timers = [];
  const els = {};
  for (const id of ids) {
    const listeners = {};
    els[id] = {
      hidden: hiddenAtStart.has(id), textContent: '', src: '', disabled: false,
      addEventListener: (type, fn) => (listeners[type] = fn),
      fire: (type) => listeners[type]?.({ preventDefault() {} }),
      removeAttribute(name) { this[name] = ''; },
      focus() {}, reset() {},
    };
  }
  els.pedido.pieza = { value: 'placa' };
  els.pedido.iniciales = { value: 'fm' };
  const location = { search, pathname: '/pedido' };
  const blocked = () => { throw new Error('QuotaExceededError'); };
  vm.runInNewContext(script, {
    document: { getElementById: (id) => els[id] },
    localStorage: brokenStorage
      ? { getItem: blocked, setItem: blocked, removeItem: blocked }
      : { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    location,
    history: { replaceState: (_s, _t, url) => { const q = url.indexOf('?'); location.search = q >= 0 ? url.slice(q) : ''; } },
    setTimeout: (fn) => timers.push(fn),
    fetch: async (url) => {
      fetches.push(url);
      const r = await estado(url);
      return { ok: r.status < 400, status: r.status, json: async () => r.body };
    },
    Intl, URLSearchParams, JSON, encodeURIComponent,
  });
  const tick = async () => { for (const fn of timers.splice(0)) await fn(); await settle(); };
  return { els, store, fetches, location, tick };
}

const qrShown = (els) => !els.pago.hidden && !els['por-pagar'].hidden && !els.qr.hidden && Boolean(els.qr.src);
const stored = { 'pedido:ultimo': 'o-1', 'pedido:o-1': JSON.stringify(ORDER) };

test('recarga con el estado fallando (red, 500, 502, cuerpo raro): nunca se pinta el QR guardado', async () => {
  for (const estado of [
    async () => { throw new Error('sin red'); },
    async () => ({ status: 500, body: {} }),
    async () => ({ status: 502, body: null }),
    async () => ({ status: 200, body: {} }),
    async () => ({ status: 200, body: null }),
  ]) {
    const p = page({ storage: stored, estado });
    await settle();
    assert.equal(qrShown(p.els), false);
  }
});

test('almacenamiento corrupto o bloqueado y ?pedido raros: no truena, y si está pagado no hay QR', async () => {
  const paid = async () => ({ status: 200, body: { status: 'paid' } });
  for (const value of ['', 'null', '{', '[]', '"x"', 'x'.repeat(1_000_000)]) {
    const p = page({ search: '?pedido=o-1', storage: { 'pedido:o-1': value }, estado: paid });
    await settle();
    assert.equal(qrShown(p.els), false, value.slice(0, 10));
    assert.equal(p.els.pagado.hidden, false, value.slice(0, 10));
  }
  for (const id of ['%3Cimg%20onerror%3D1%3E', '..%2F..%2Fx', 'ultimo', '%E0%A4%A', 'a'.repeat(100_000)]) {
    const p = page({ search: `?pedido=${id}`, storage: stored, estado: paid });
    await settle();
    assert.equal(qrShown(p.els), false);
    assert.ok(p.fetches.every((u) => /^\/api\/pedidos\/[^/?#]+\/estado$/.test(u)));
  }
  const blocked = page({ search: '?pedido=o-1', brokenStorage: true, estado: paid });
  await settle();
  assert.equal(blocked.els.pagado.hidden, false);
});

test('pedido pendiente abandonado (QR vencido a las 24 h): la página deja hacer otro pedido', async () => {
  const buttons = [...html.matchAll(/<button[^>]*\sid="([^"]+)"/g)].map((m) => m[1]).filter((id) => id !== 'enviar');
  for (const [name, opts] of [['con QR guardado', { storage: stored }], ['sin nada guardado', { search: '?pedido=o-1' }]]) {
    // El servidor sigue diciendo pending para siempre: no hay estado «vencido».
    let canOrder = false;
    for (const button of [null, ...buttons]) {
      const p = page(opts);
      await settle();
      // «otro» vive dentro de #pagado, oculto en un pedido pendiente: el cliente no lo puede tocar.
      if (button === 'otro' && p.els.pagado.hidden) continue;
      if (button) p.els[button].fire('click');
      if (!p.els.pedido.hidden) canOrder = true;
    }
    assert.equal(canOrder, true, `${name}: no hay forma de volver al formulario`);
  }
});

test('el prompt cuenta como pagado cada estado que estado_pedido devuelve para un pedido pagado', () => {
  const states = ['en_cola', 'imprimiendo', 'terminado', 'error'].map((estado) =>
    orderEstado({ orderByNumRef: () => ({ status: 'paid', order_id: 'o' }), job: () => ({ estado }) }, '1234567'));
  const s = read('scripts/system-prompt.md');
  const rule = s.slice(s.indexOf('## Paid orders: never resend the QR'), s.indexOf('## Command-line tools'));
  for (const state of new Set(states)) assert.ok(rule.includes(`\`${state}\``), `la regla no menciona el estado «${state}»`);
});

test('/estado con ids raros o enormes responde 404 sin tumbar el servidor; 20 pedidos a la vez son distintos', async () => {
  const db = new PeyDb(':memory:');
  let n = 0;
  const pey = { async createQr() { await settle(); return { id: `qr${++n}`, qrString: 'x', qrImage: 'eA==' }; } };
  const app = express().use(peyRouter({ db: () => db, pey, notify: async () => {}, webhookSecret: 'whsec_eA==', log: { log() {}, warn() {}, error() {} }, webLimit: { max: 100, windowMs: 1000 } }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const id of ["' OR 1=1 --", '%', 'ñ', 'a'.repeat(4000)]) {
      assert.equal((await fetch(`${base}/api/pedidos/${encodeURIComponent(id)}/estado`)).status, 404);
    }
    const orders = await Promise.all(Array.from({ length: 20 }, async () =>
      (await fetch(`${base}/api/pedidos/web`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pieza":"llavero","iniciales":"AB"}' })).json()));
    const rows = orders.map((o) => db.order(o.orderId));
    for (const key of ['order_id', 'num_ref', 'codi_qr_id']) assert.equal(new Set(rows.map((r) => r[key])).size, 20, key);
  } finally {
    server.close();
    db.close();
  }
});
