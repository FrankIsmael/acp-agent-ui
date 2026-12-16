// Revisión del pendiente #22 (ghosty-dev-revisor): el aviso al cliente no frena ni rompe el cobro ni la impresión.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { PeyDb } from '../server/pey-db.mjs';
import { peyRouter, signWebhook } from '../server/pey-orders.mjs';
import { parseAgentTokens, printRouter } from '../server/print-jobs.mjs';
import { notifierFromEnv } from '../server/ghosty-hook.mjs';

const TOKEN = 'token-de-pedidos-rev';
const SECRET = `whsec_${Buffer.from('secreto-rev-22').toString('base64')}`;
const AGENT = 'token-agente-rev';
const HOOK_URL = 'https://hooks.example/api/hooks/in/ghk_SECRETO';
const PHONE_REF = 'wa:5215550001111';
const INICIALES = 'QZX';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const silent = { log() {}, warn() {}, error() {} };

// ---------- 6. webhook de Pey y reporte de impresión: segundo plano y datos del directive ----------

async function setupServer({ notify, staleMs = 300_000 }) {
  const db = new PeyDb(':memory:');
  const logs = [];
  const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  const pey = {
    async createQr() {
      return { id: `qr${Math.random()}`, qrString: '{}', qrImage: Buffer.from('x').toString('base64') };
    },
    async getTransaction(id) {
      const order = db.db.prepare('SELECT amount_cents FROM pey_orders ORDER BY created_at DESC LIMIT 1').get();
      return { id, status: 'PAID', amount: order.amount_cents / 100 };
    },
  };
  const print = printRouter({
    db: () => db, notify, pedidosToken: TOKEN, agentTokens: parseAgentTokens(`mac:${AGENT}`),
    mediaDir: mkdtempSync(join(tmpdir(), 'rev22-')), publicUrl: 'https://t.example', staleMs, log,
  });
  const app = express().use(peyRouter({ db: () => db, pey, notify, pedidosToken: TOKEN, webhookSecret: SECRET, log })).use(print);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token = TOKEN) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(3000) });
  const newOrder = async () => (await post('/api/pedidos', { pieza: 'llavero', iniciales: INICIALES, ghostyRef: PHONE_REF })).json();
  const webhook = (order, id = 'msg_1') => {
    const ts = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ type: 'codi.qr.payment_received', transactionId: `tx_${id}`, numRef: order.numRef });
    return fetch(`${base}/api/pey/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${signWebhook(SECRET, id, ts, raw)}` },
      body: raw,
      signal: AbortSignal.timeout(3000),
    });
  };
  const close = () => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => (db.close(), resolve()));
  });
  return { db, base, logs, post, newOrder, webhook, close };
}

const unhandled = [];
process.on('unhandledRejection', (reason) => unhandled.push(reason));

test('webhook de Pey responde aunque el turno del agente nunca termine', async () => {
  let started = 0;
  const t = await setupServer({ notify: () => { started += 1; return new Promise(() => {}); } });
  try {
    const order = await t.newOrder();
    const t0 = Date.now();
    const res = await t.webhook(order);
    assert.equal(res.status, 200);
    assert.ok(Date.now() - t0 < 2000);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(started, 1);
  } finally {
    await t.close();
  }
});

for (const [name, notify] of [
  ['rechaza', async () => { throw new Error('Ghosty no contestó en WhatsApp (409 reply_failed)'); }],
  ['truena síncrono', () => { throw new Error('boom síncrono'); }],
  ['devuelve algo que no es promesa', () => 42],
]) {
  test(`webhook de Pey con un notificador que ${name}: 200 y no hay rechazo sin manejar`, async () => {
    const before = unhandled.length;
    const t = await setupServer({ notify });
    try {
      const order = await t.newOrder();
      const res = await t.webhook(order);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).pagado, true);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(unhandled.length, before);
    } finally {
      await t.close();
    }
  });
}

test('el reporte final del agente de impresión responde sin esperar y sin rechazos sin manejar', async () => {
  for (const notify of [() => new Promise(() => {}), async () => { throw new Error('409'); }]) {
    const before = unhandled.length;
    const t = await setupServer({ notify });
    try {
      const order = await t.newOrder();
      assert.equal((await t.webhook(order)).status, 200);
      const { numRef } = await (await t.post('/api/agent/jobs/next', {}, AGENT)).json();
      const t0 = Date.now();
      assert.equal((await t.post(`/api/agent/jobs/${numRef}/estado`, { estado: 'error', motivo: 'x' }, AGENT)).status, 200);
      assert.ok(Date.now() - t0 < 2000);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(unhandled.length, before);
    } finally {
      await t.close();
    }
  }
});

test('flujo completo con el aviso de entrada (pago y pieza lista): Idempotency-Key, sin iniciales, teléfono ni liga en logs', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    await new Promise((r) => setTimeout(r, 300));
    return json(202, { event: { id: 'evt_1' } });
  };
  let notify;
  const t = await setupServer({ notify: (m) => notify(m) });
  notify = notifierFromEnv({ env: { GHOSTY_INBOUND_HOOK_URL: HOOK_URL }, fetchImpl, log: silent });
  try {
    const order = await t.newOrder();
    const t0 = Date.now();
    assert.equal((await t.webhook(order)).status, 200);
    assert.ok(Date.now() - t0 < 250, 'el webhook esperó al aviso');
    const { numRef } = await (await t.post('/api/agent/jobs/next', {}, AGENT)).json();
    await t.post(`/api/agent/jobs/${numRef}/estado`, { estado: 'imprimiendo' }, AGENT);
    const foto = await fetch(`${t.base}/api/agent/jobs/${numRef}/media/foto`, {
      method: 'PUT', headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${AGENT}` }, body: Buffer.from([0xff, 0xd8, 0xff]),
    });
    assert.ok(foto.status < 300, `foto ${foto.status}`);
    assert.equal((await t.post(`/api/agent/jobs/${numRef}/estado`, { estado: 'terminado' }, AGENT)).status, 200);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => c.init.headers['Idempotency-Key']), [`${numRef}-paid`, `${numRef}-imprimiendo`, `${numRef}-terminado`]);
    const [paid, , listo] = calls.map((c) => JSON.parse(c.init.body));
    assert.deepEqual(paid, { ghostyRef: PHONE_REF, status: 'paid', numRef });
    assert.equal(listo.status, 'terminado');
    assert.match(listo.photoUrl, /^https:\/\/t\.example\/api\/print\/media\/\S+\/foto$/);
    for (const call of calls) for (const leak of [INICIALES, order.orderId]) assert.ok(!call.init.body.includes(leak), `${leak} en: ${call.init.body}`);
    assert.ok(!t.logs.join('\n').includes('ghk_'), t.logs.join('\n'));
  } finally {
    await t.close();
  }
});

test('el barrido de trabajos vencidos no deja la consulta esperando el turno de Ghosty', async () => {
  const t = await setupServer({ notify: () => new Promise(() => {}), staleMs: 1 });
  try {
    const order = await t.newOrder();
    await t.webhook(order);
    const { numRef } = await (await t.post('/api/agent/jobs/next', {}, AGENT)).json();
    assert.equal((await t.post(`/api/agent/jobs/${numRef}/estado`, { estado: 'imprimiendo' }, AGENT)).status, 200);
    await new Promise((r) => setTimeout(r, 20));
    const res = await t.post('/api/agent/jobs/next', {}, AGENT).catch((error) => error);
    assert.ok(!(res instanceof Error), `la consulta se colgó: ${res?.name}`);
  } finally {
    await t.close();
  }
});
