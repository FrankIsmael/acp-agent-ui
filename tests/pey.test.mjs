import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { PeyDb } from '../server/pey-db.mjs';
import { newNumRef, peyRouter, pricesFromEnv, signWebhook, validateOrder, verifyWebhook } from '../server/pey-orders.mjs';

const TOKEN = 'token-de-pedidos-123';
const SECRET = `whsec_${Buffer.from('secreto-de-pey-para-pruebas').toString('base64')}`;
const QR_PNG = Buffer.from('png-falso').toString('base64');
const quiet = { warn() {}, error() {} };

// Un servidor real en un puerto libre, con Pey y Ghosty falsos.
async function setup({ txStatus = 'PAID', txAmount, txFails = false, txExtra = {}, qrImage = QR_PNG, renderQr, webLimit, nowMs, notifyImpl } = {}) {
  const db = new PeyDb(':memory:');
  const calls = { createQr: [], getTransaction: [], notify: [] };
  let qrN = 0;
  let status = txStatus;
  const pey = {
    async createQr(body) {
      calls.createQr.push(body);
      return { id: `qr${++qrN}`, qrString: '{"TYP":20}', qrImage };
    },
    async getTransaction(id) {
      calls.getTransaction.push(id);
      if (txFails) throw new Error('Pey caído');
      const order = db.db.prepare('SELECT amount_cents FROM pey_orders LIMIT 1').get();
      return { id, status, amount: txAmount ?? order.amount_cents / 100, ...txExtra };
    },
  };
  const notify = notifyImpl ? (message) => (calls.notify.push(message), notifyImpl(message)) : async (message) => calls.notify.push(message);
  const logs = [];
  const log = { warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  const app = express().use(peyRouter({ db: () => db, pey, notify, pedidosToken: TOKEN, webhookSecret: SECRET, log, ...(renderQr ? { renderQr } : {}), ...(webLimit ? { webLimit } : {}), ...(nowMs ? { nowMs } : {}) }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const order = (body, auth = `Bearer ${TOKEN}`) =>
    fetch(`${base}/api/pedidos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify(body),
    });
  const webOrder = (body) =>
    fetch(`${base}/api/pedidos/web`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const estado = (orderId) => fetch(`${base}/api/pedidos/${encodeURIComponent(orderId)}/estado`);
  const get = (path) => fetch(`${base}${path}`);
  const webhook = (payload, { id = 'msg_1', ts = Math.floor(Date.now() / 1000), secret = SECRET, path = '/api/pey/webhook' } = {}) => {
    const raw = JSON.stringify(payload);
    return fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': String(ts),
        'webhook-signature': `v1,${signWebhook(secret, id, ts, raw)}`,
      },
      body: raw,
    });
  };
  const close = () => new Promise((resolve) => server.close(() => (db.close(), resolve())));
  return { db, calls, logs, order, webOrder, estado, get, webhook, close, setStatus: (value) => (status = value) };
}

const paidEvent = (created, extra = {}) => ({
  type: 'codi.qr.payment_received',
  amount: 20,
  codiQrId: 'qr1',
  numRef: created.numRef,
  transactionId: '01TXN0000000000000000000001',
  ...extra,
});

test('base vieja sin qr_string: abre sin error, recibe la columna y abrirla dos veces no falla', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pey-db-'));
  const path = join(dir, 'pey.db');
  try {
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE pey_orders (
      order_id TEXT PRIMARY KEY, num_ref TEXT NOT NULL, codi_qr_id TEXT, amount_cents INTEGER NOT NULL,
      pieza TEXT NOT NULL, iniciales TEXT NOT NULL, ghosty_ref TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
      transaction_id TEXT UNIQUE, created_at INTEGER NOT NULL, paid_at INTEGER)`);
    old.prepare("INSERT INTO pey_orders (order_id, num_ref, amount_cents, pieza, iniciales, ghosty_ref, created_at) VALUES ('o1', '1234567', 2000, 'llavero', 'AB', 'wa:1', 1)").run();
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = new PeyDb(path);
      const cols = db.db.prepare('PRAGMA table_info(pey_orders)').all().map((c) => c.name);
      assert.equal(cols.filter((c) => c === 'qr_string').length, 1);
      assert.equal(db.order('o1').iniciales, 'AB');
      db.setQrString('o1', '{"TYP":20}');
      assert.equal(db.order('o1').qr_string, '{"TYP":20}');
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tablas pey_orders, pey_webhook_events, y print_jobs en :memory:', () => {
  const db = new PeyDb(':memory:');
  const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(tables, ['pey_orders', 'pey_webhook_events', 'print_jobs']);
  const cols = db.db.prepare('PRAGMA table_info(pey_orders)').all().map((c) => c.name);
  assert.deepEqual(cols, ['order_id', 'num_ref', 'codi_qr_id', 'qr_string', 'amount_cents', 'pieza', 'iniciales', 'ghosty_ref', 'status', 'transaction_id', 'created_at', 'paid_at']);
  db.close();
});

test('la nave no se puede pedir sin PEY_NAVE=on', () => {
  assert.equal(validateOrder({ pieza: 'nave', ghostyRef: 'wa:521' }).ok, false);
});

test('la nave no lleva iniciales: se aceptan vacías y se ignoran las que manden', (t) => {
  process.env.PEY_NAVE = 'on';
  t.after(() => delete process.env.PEY_NAVE);
  const value = { pieza: 'nave', iniciales: '', ghostyRef: 'wa:521' };
  assert.deepEqual(validateOrder({ pieza: 'nave', ghostyRef: 'wa:521' }), { ok: true, value });
  assert.deepEqual(validateOrder({ pieza: 'Nave', iniciales: 'PL', ghostyRef: 'wa:521' }), { ok: true, value });
});

test('validación: pieza conocida, iniciales A-Z de 1 a 3 (a mayúsculas) y ghostyRef', () => {
  assert.deepEqual(validateOrder({ pieza: 'Llavero', iniciales: 'abc', ghostyRef: 'wa:521' }), {
    ok: true,
    value: { pieza: 'llavero', iniciales: 'ABC', ghostyRef: 'wa:521' },
  });
  for (const bad of [
    { pieza: 'taza', iniciales: 'AB', ghostyRef: 'x' },
    { pieza: 'placa', iniciales: 'ABCD', ghostyRef: 'x' },
    { pieza: 'placa', iniciales: 'A1', ghostyRef: 'x' },
    { pieza: 'placa', iniciales: '', ghostyRef: 'x' },
    { pieza: 'placa', iniciales: 'Ñ', ghostyRef: 'x' },
    { pieza: 'placa', iniciales: 'AB', ghostyRef: '  ' },
    { pieza: 'placa', iniciales: 'AB', ghostyRef: '.' },
    { pieza: 'placa', iniciales: 'AB', ghostyRef: ' .. ' },
    null,
  ]) assert.equal(validateOrder(bad).ok, false, JSON.stringify(bad));
});

test('numRef de 7 dígitos que no repite uno pendiente', () => {
  for (let i = 0; i < 200; i++) assert.match(newNumRef(() => false), /^\d{7}$/);
  let first;
  const ref = newNumRef((r) => {
    if (first !== undefined) return false;
    first = r;
    return true; // el primero ya lo usa un pedido pendiente
  });
  assert.notEqual(ref, first);
  assert.match(ref, /^\d{7}$/);
});

test('firma Standard Webhooks: válida, alterada, vieja (>5 min) y del futuro', () => {
  const now = 1_790_000_000;
  const body = '{"a":1}';
  const headers = (ts, sig = signWebhook(SECRET, 'm1', ts, body)) => ({ 'webhook-id': 'm1', 'webhook-timestamp': String(ts), 'webhook-signature': `v0,xx v1,${sig}` });
  assert.equal(verifyWebhook(SECRET, headers(now), body, now), true);
  assert.equal(verifyWebhook(SECRET, headers(now), '{"a":2}', now), false);
  assert.equal(verifyWebhook(SECRET, headers(now - 301), body, now), false);
  assert.equal(verifyWebhook(SECRET, headers(now + 301), body, now), false);
  assert.equal(verifyWebhook(SECRET, { ...headers(now), 'webhook-signature': undefined }, body, now), false);
  assert.equal(verifyWebhook('', headers(now), body, now), false);
});

test('pedido válido con token correcto: orderId, numRef de 7 dígitos y QR', async () => {
  const t = await setup();
  try {
    const res = await t.order({ pieza: 'placa', iniciales: 'fm', ghostyRef: 'wa:5215550001111' });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.match(body.orderId, /^[0-9a-f-]{36}$/);
    assert.match(body.numRef, /^\d{7}$/);
    assert.equal(body.qrImage, `data:image/png;base64,${QR_PNG}`);
    assert.equal(body.expiresIn, 86400);
    const [sent] = t.calls.createQr;
    assert.deepEqual(
      { ...sent, metadata: undefined },
      { amount: 20, concept: 'Ghosty placa FM', numRef: body.numRef, expiration: 86400, generateImage: true, metadata: undefined },
    );
    assert.ok(sent.concept.length <= 40);
    assert.equal(sent.metadata.orderId, body.orderId);
    const row = t.db.order(body.orderId);
    assert.equal(row.status, 'pending');
    assert.equal(row.codi_qr_id, 'qr1');
    assert.equal(row.iniciales, 'FM');
  } finally {
    await t.close();
  }
});

test('pedido sin token o con token malo → 401; pieza desconocida o iniciales inválidas → 400', async () => {
  const t = await setup();
  try {
    const ok = { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' };
    assert.equal((await t.order(ok, null)).status, 401);
    assert.equal((await t.order(ok, 'Bearer otro-token')).status, 401);
    assert.equal((await t.order(ok, TOKEN)).status, 401);
    assert.equal((await t.order({ ...ok, pieza: 'taza' })).status, 400);
    assert.equal((await t.order({ ...ok, iniciales: 'ABCD' })).status, 400);
    assert.equal((await t.order({ ...ok, iniciales: '12' })).status, 400);
    assert.equal(t.calls.createQr.length, 0);
    assert.equal(t.db.db.prepare('SELECT COUNT(*) n FROM pey_orders').get().n, 0);
  } finally {
    await t.close();
  }
});

test('webhook con firma inválida o de más de 5 minutos → 401 y no cambia nada', async () => {
  const t = await setup();
  try {
    const created = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).json();
    const event = paidEvent(created);
    const bad = await t.webhook(event, { secret: `whsec_${Buffer.from('otro').toString('base64')}` });
    assert.equal(bad.status, 401);
    const old = await t.webhook(event, { ts: Math.floor(Date.now() / 1000) - 6 * 60 });
    assert.equal(old.status, 401);
    assert.equal(t.db.order(created.orderId).status, 'pending');
    assert.equal(t.db.db.prepare('SELECT COUNT(*) n FROM pey_webhook_events').get().n, 0);
    assert.equal(t.calls.getTransaction.length, 0);
    assert.equal(t.calls.notify.length, 0);
  } finally {
    await t.close();
  }
});

test('el mismo webhook dos veces: pagada una vez y un solo aviso «Pago confirmado…»', async () => {
  const t = await setup();
  try {
    const created = await (await t.order({ pieza: 'portatarjetas', iniciales: 'xyz', ghostyRef: 'wa:5215550001111' })).json();
    const event = paidEvent(created);
    const first = await t.webhook(event);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, pagado: true, duplicado: false });
    const again = await t.webhook(event);
    assert.equal(again.status, 200);
    assert.equal((await again.json()).duplicado, true);
    // Mismo pago con otro webhook-id (reintento con id nuevo): tampoco paga ni avisa otra vez.
    const otherId = await t.webhook(event, { id: 'msg_2' });
    assert.equal((await otherId.json()).duplicado, true);
    const row = t.db.order(created.orderId);
    assert.equal(row.status, 'paid');
    assert.equal(row.transaction_id, event.transactionId);
    assert.ok(row.paid_at > 0);
    assert.deepEqual(t.calls.notify, [
      {
        ghostyRef: 'wa:5215550001111',
        text: 'Pago confirmado: tu portatarjetas XYZ entra a la cola de impresión',
        aviso: { tipo: 'pagado', folio: created.numRef, pieza: 'portatarjetas' },
      },
    ]);
  } finally {
    await t.close();
  }
});

test('dos entregas simultáneas del mismo webhook: un solo aviso', async () => {
  const t = await setup();
  try {
    const created = await (await t.order({ pieza: 'llavero', iniciales: 'A', ghostyRef: 'wa:9' })).json();
    const event = paidEvent(created);
    const results = await Promise.all([t.webhook(event), t.webhook(event)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    assert.equal(t.calls.notify.length, 1);
    assert.equal(t.db.order(created.orderId).status, 'paid');
  } finally {
    await t.close();
  }
});

test('si Pey no confirma la transacción como PAID: 503 (Pey reintenta), orden pendiente y queda registro', async () => {
  const t = await setup({ txStatus: 'PENDING' });
  try {
    const created = await (await t.order({ pieza: 'placa', iniciales: 'AB', ghostyRef: 'wa:1' })).json();
    const res = await t.webhook(paidEvent(created));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).confirmado, false);
    assert.equal(t.db.order(created.orderId).status, 'pending');
    assert.equal(t.db.order(created.orderId).transaction_id, null);
    assert.equal(t.db.webhookResult('msg_1'), 'sin_confirmar');
    assert.equal(t.calls.getTransaction.length, 1);
    assert.equal(t.calls.notify.length, 0);
  } finally {
    await t.close();
  }
});

test('transacción PAID por menos del precio: sigue pendiente', async () => {
  const t = await setup({ txAmount: 1 });
  try {
    const created = await (await t.order({ pieza: 'placa', iniciales: 'AB', ghostyRef: 'wa:1' })).json();
    await t.webhook(paidEvent(created));
    assert.equal(t.db.order(created.orderId).status, 'pending');
    assert.equal(t.calls.notify.length, 0);
  } finally {
    await t.close();
  }
});

test('la URL registrada en Pey (/webhooks/pey) también paga y valida la firma', async () => {
  const t = await setup();
  try {
    const created = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).json();
    const event = paidEvent(created);
    const bad = await t.webhook(event, { path: '/webhooks/pey', secret: `whsec_${Buffer.from('otro').toString('base64')}` });
    assert.equal(bad.status, 401);
    const ok = await t.webhook(event, { path: '/webhooks/pey' });
    assert.equal(ok.status, 200);
    assert.equal(t.db.order(created.orderId).status, 'paid');
    assert.equal(t.calls.notify.length, 1);
  } finally {
    await t.close();
  }
});

test('si falla GET /transaction/{id}: 502 y el webhook no queda registrado (Pey reintenta)', async () => {
  const t = await setup({ txFails: true });
  try {
    const created = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).json();
    const res = await t.webhook(paidEvent(created));
    assert.equal(res.status, 502);
    assert.equal(t.db.webhookResult('msg_1'), undefined);
    assert.equal(t.db.order(created.orderId).status, 'pending');
    assert.equal(t.calls.notify.length, 0);
  } finally {
    await t.close();
  }
});

test('webhook sin_confirmar se reintenta con el mismo id y paga cuando Pey ya confirma', async () => {
  const t = await setup({ txStatus: 'PENDING' });
  try {
    const created = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).json();
    assert.equal((await t.webhook(paidEvent(created))).status, 503);
    assert.equal(t.db.order(created.orderId).status, 'pending');
    t.setStatus('PAID');
    const retry = await t.webhook(paidEvent(created));
    assert.equal(retry.status, 200);
    assert.equal(t.db.order(created.orderId).status, 'paid');
    assert.equal(t.calls.notify.length, 1);
  } finally {
    await t.close();
  }
});

test('PEY_PRECIOS: default de $20, válido y mal formado sin tronar', () => {
  const warns = [];
  const log = { warn: (m) => warns.push(m) };
  assert.deepEqual(pricesFromEnv(undefined, log), { llavero: 2000, placa: 2000, portatarjetas: 2000, nave: 2000 });
  assert.deepEqual(pricesFromEnv('{"llavero":0.01}', log), { llavero: 1, placa: 2000, portatarjetas: 2000, nave: 2000 });
  assert.deepEqual(pricesFromEnv('{no es json', log), { llavero: 2000, placa: 2000, portatarjetas: 2000, nave: 2000 });
  assert.deepEqual(pricesFromEnv('[1]', log), { llavero: 2000, placa: 2000, portatarjetas: 2000, nave: 2000 });
  assert.deepEqual(pricesFromEnv('{"placa":"abc"}', log), { llavero: 2000, placa: 2000, portatarjetas: 2000, nave: 2000 });
  assert.equal(warns.length, 3);
});

test('un segundo pago al mismo QR ya pagado: no avisa otra vez y deja aviso en el log', async () => {
  const t = await setup();
  try {
    const created = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).json();
    assert.equal((await t.webhook(paidEvent(created), { id: 'msg_a' })).status, 200);
    const res = await t.webhook(paidEvent(created, { transactionId: '01TXN0000000000000000000002' }), { id: 'msg_b' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, pagado: true, duplicado: true });
    const row = t.db.order(created.orderId);
    assert.equal(row.status, 'paid');
    assert.equal(row.transaction_id, '01TXN0000000000000000000001');
    assert.equal(t.calls.notify.length, 1);
    assert.equal(t.db.webhookResult('msg_b'), 'pago_extra');
    assert.ok(
      t.logs.some((m) => m.includes('pago extra') && m.includes('01TXN0000000000000000000002') && m.includes('revisar devolución')),
    );
    // Un solo trabajo de impresión, el del primer pago.
    const jobs = () => t.db.db.prepare('SELECT order_id FROM print_jobs').all();
    assert.equal(jobs().length, 1);
    // Si Pey reintenta el mismo aviso del pago extra, no se duplica nada.
    const again = await t.webhook(paidEvent(created, { transactionId: '01TXN0000000000000000000002' }), { id: 'msg_b' });
    assert.equal((await again.json()).duplicado, true);
    assert.equal(t.calls.notify.length, 1);
    assert.equal(jobs().length, 1);
    assert.equal(t.db.webhookResult('msg_b'), 'pago_extra');
  } finally {
    await t.close();
  }
});

test('transacción PAID de otra referencia o de otro QR: el pedido sigue pendiente', async () => {
  for (const txExtra of [{ numRef: '0000000' }, { codiQrId: 'qr-ajeno' }]) {
    const t = await setup({ txExtra });
    try {
      const created = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).json();
      const res = await t.webhook(paidEvent(created));
      assert.equal(res.status, 200);
      assert.equal(t.db.order(created.orderId).status, 'pending');
      assert.equal(t.db.webhookResult('msg_1'), 'no_coincide');
      assert.equal(t.calls.notify.length, 0);
    } finally {
      await t.close();
    }
  }
  // Con la misma referencia y el mismo QR, sí paga.
  const t = await setup({ txExtra: { codiQrId: 'qr1' } });
  try {
    const created = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).json();
    assert.equal((await t.webhook(paidEvent(created))).status, 200);
    assert.equal(t.db.order(created.orderId).status, 'paid');
  } finally {
    await t.close();
  }
});

test('si falla dibujar el QR: 201 con qrString y sin pedido atorado en error', async () => {
  const t = await setup({ qrImage: null, renderQr: () => { throw new Error('qrcode roto'); } });
  try {
    const res = await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.qrImage, null);
    assert.equal(body.qrString, '{"TYP":20}');
    assert.equal(t.db.order(body.orderId).codi_qr_id, 'qr1');
    assert.ok(t.logs.some((m) => m.includes('no se dibujó el QR')));
    assert.equal((await t.webhook(paidEvent(body))).status, 200);
    assert.equal(t.db.order(body.orderId).status, 'paid');
  } finally {
    await t.close();
  }
});

test('pedido web sin token: 201 con QR, monto y numRef; valida igual que /api/pedidos', async () => {
  const t = await setup();
  try {
    const res = await t.webOrder({ pieza: 'portatarjetas', iniciales: 'ab' });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.match(body.orderId, /^[0-9a-f-]{36}$/);
    assert.match(body.numRef, /^\d{7}$/);
    assert.equal(body.amount, 20);
    assert.equal(body.qrImage, `data:image/png;base64,${QR_PNG}`);
    const row = t.db.order(body.orderId);
    assert.equal(row.ghosty_ref, `web:${body.orderId}`);
    assert.equal(row.iniciales, 'AB');
    assert.equal((await t.webOrder({ pieza: 'taza', iniciales: 'AB' })).status, 400);
    assert.equal((await t.webOrder({ pieza: 'llavero', iniciales: 'ABCD' })).status, 400);
    assert.equal((await t.webOrder({ pieza: 'llavero', iniciales: '12' })).status, 400);
    assert.equal(t.calls.createQr.length, 1);
  } finally {
    await t.close();
  }
});

test('el agente no puede usar un ghostyRef web: (está reservado a la página)', async () => {
  const t = await setup();
  try {
    assert.equal((await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: 'web:x' })).status, 400);
    assert.equal(t.calls.createQr.length, 0);
  } finally {
    await t.close();
  }
});

test('límite por IP: 5 pedidos web cada 10 minutos, el sexto → 429; pasada la ventana, vuelve a dejar', async () => {
  let now = 1_000_000;
  const t = await setup({ nowMs: () => now });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await t.webOrder({ pieza: 'llavero', iniciales: 'A' })).status, 201);
    const blocked = await t.webOrder({ pieza: 'llavero', iniciales: 'A' });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal(t.calls.createQr.length, 5);
    now += 10 * 60 * 1000;
    assert.equal((await t.webOrder({ pieza: 'llavero', iniciales: 'A' })).status, 201);
    // El límite es sólo de la ruta pública: el agente con token no se cuenta.
    assert.equal((await t.order({ pieza: 'llavero', iniciales: 'A', ghostyRef: 'wa:1' })).status, 201);
  } finally {
    await t.close();
  }
});

test('estado: sólo { status }, pending → paid tras el webhook, sin aviso a Ghosty; orderId inexistente → 404', async () => {
  const t = await setup();
  try {
    const created = await (await t.webOrder({ pieza: 'placa', iniciales: 'FM' })).json();
    let res = await t.estado(created.orderId);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { status: 'pending' });

    assert.equal((await t.webhook(paidEvent(created))).status, 200);
    res = await t.estado(created.orderId);
    assert.deepEqual(await res.json(), { status: 'paid' });
    assert.equal(t.db.order(created.orderId).status, 'paid');
    assert.equal(t.calls.notify.length, 0);
    // El pedido web también entra a la cola de impresión.
    assert.equal(t.db.job(created.orderId)?.iniciales, 'FM');

    assert.equal((await t.estado('no-existe')).status, 404);
  } finally {
    await t.close();
  }
});

test('página /pedido: las tres piezas, iniciales de 1 a 3 y espera del pago con el endpoint de estado', async () => {
  const t = await setup();
  try {
    const res = await t.get('/pedido');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.match(html, /name="viewport" content="width=device-width/);
    for (const pieza of ['llavero', 'placa', 'portatarjetas']) assert.match(html, new RegExp(`value="${pieza}"`));
    assert.match(html, /maxlength="3"/);
    assert.match(html, /\/api\/pedidos\/web/);
    assert.match(html, /\/api\/pedidos\/\$\{encodeURIComponent\(orderId\)\}\/estado/);
    assert.match(html, /Pago confirmado, imprimiendo tu \$\{pieza\} \$\{iniciales\}/);
  } finally {
    await t.close();
  }
});

test('el webhook responde sin esperar el turno del agente: el aviso corre en segundo plano', async () => {
  let release;
  const pending = new Promise((resolve) => (release = resolve));
  const t = await setup({ notifyImpl: () => pending });
  try {
    const created = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: '5215550001111' })).json();
    const response = await Promise.race([
      t.webhook(paidEvent(created)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('el webhook esperó al aviso')), 2000)),
    ]);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).pagado, true);
    assert.equal(t.calls.notify.length, 1);
    release();
  } finally {
    await t.close();
  }
});

test('si el aviso en segundo plano falla, el pedido queda pagado y el error va al log', async () => {
  const t = await setup({ notifyImpl: async () => { throw new Error('409 reply_failed: lo contesta otro agente'); } });
  try {
    const created = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: '5215550001111' })).json();
    const response = await t.webhook(paidEvent(created));
    assert.equal(response.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(t.db.order(created.orderId).status, 'paid');
    assert.ok(t.logs.some((m) => m.includes('no se avisó en Ghosty') && m.includes('lo contesta otro agente')));
  } finally {
    await t.close();
  }
});

test('dos pedidos del mismo ghostyRef: orderId, numRef y codi_qr_id propios; pagar otra vez el QR 1 no paga el 2', async () => {
  const t = await setup();
  try {
    const ref = 'wa:5215550001111';
    const p1 = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: ref })).json();
    assert.equal((await t.webhook(paidEvent(p1), { id: 'msg_p1' })).status, 200);
    const p2 = await (await t.order({ pieza: 'llavero', iniciales: 'AB', ghostyRef: ref })).json();
    const web1 = await (await t.webOrder({ pieza: 'placa', iniciales: 'CD' })).json();
    const web2 = await (await t.webOrder({ pieza: 'placa', iniciales: 'CD' })).json();
    const rows = [p1, p2, web1, web2].map((o) => t.db.order(o.orderId));
    assert.equal(new Set(rows.map((r) => r.order_id)).size, 4);
    assert.equal(new Set(rows.map((r) => r.num_ref)).size, 4);
    assert.equal(new Set(rows.map((r) => r.codi_qr_id)).size, 4);
    assert.ok(rows.every((r) => r.codi_qr_id));
    assert.equal(t.calls.createQr.length, 4);
    // El cliente vuelve a pagar el QR del pedido 1 (ya pagado): el pedido 2 sigue pendiente.
    const again = await t.webhook(paidEvent(p1, { transactionId: '01TXN0000000000000000000002' }), { id: 'msg_p1b' });
    assert.deepEqual(await again.json(), { ok: true, pagado: true, duplicado: true });
    assert.equal(t.db.order(p1.orderId).status, 'paid');
    assert.equal(t.db.order(p1.orderId).transaction_id, '01TXN0000000000000000000001');
    assert.equal(t.db.order(p2.orderId).status, 'pending');
    assert.equal((await (await t.estado(p2.orderId)).json()).status, 'pending');
    // Sólo con el pago a su propio QR se paga el pedido 2.
    const pay2 = await t.webhook(paidEvent(p2, { codiQrId: t.db.order(p2.orderId).codi_qr_id, transactionId: '01TXN0000000000000000000003' }), { id: 'msg_p2' });
    assert.deepEqual(await pay2.json(), { ok: true, pagado: true, duplicado: false });
    assert.equal(t.db.order(p2.orderId).status, 'paid');
  } finally {
    await t.close();
  }
});
