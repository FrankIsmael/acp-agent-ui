import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { PeyDb } from '../server/pey-db.mjs';
import { pedidosMcpRouter, TOOLS } from '../server/pedidos-mcp.mjs';
import { peyRouter, signWebhook } from '../server/pey-orders.mjs';

const MCP_TOKEN = 'token-mcp-de-pruebas';
const SECRET = `whsec_${Buffer.from('secreto-de-pey-para-pruebas').toString('base64')}`;
const QR_PNG = Buffer.from('png-falso').toString('base64');
const quiet = { log() {}, warn() {}, error() {} };

// Servidor real con el router MCP y el de Pey (para el webhook), Pey y Ghosty falsos.
async function setup({ pey: withPey = true, token = MCP_TOKEN, publicUrl = '' } = {}) {
  const db = new PeyDb(':memory:');
  const calls = { createQr: [], notify: [], mcpNotify: [] };
  const pey = {
    async createQr(body) {
      calls.createQr.push(body);
      return { id: `qr${calls.createQr.length}`, qrString: '{"TYP":20}', qrImage: QR_PNG };
    },
    async getTransaction(id) {
      const order = db.db.prepare('SELECT amount_cents FROM pey_orders LIMIT 1').get();
      return { id, status: 'PAID', amount: order.amount_cents / 100 };
    },
  };
  const app = express()
    .use(pedidosMcpRouter({ db: () => db, pey: withPey ? pey : null, token, log: quiet, publicUrl, notify: async (m) => calls.mcpNotify.push(m) }))
    .use(peyRouter({ db: () => db, pey, notify: async (m) => calls.notify.push(m), pedidosToken: 'x', webhookSecret: SECRET, log: quiet }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, auth = `Bearer ${MCP_TOKEN}`) =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify(body),
    });
  let n = 0;
  const rpc = async (method, params) => (await post({ jsonrpc: '2.0', id: ++n, method, params })).json();
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  const webhook = (payload, id = 'msg_1') => {
    const raw = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000);
    return fetch(`${base}/api/pey/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${signWebhook(SECRET, id, ts, raw)}` },
      body: raw,
    });
  };
  const orders = () => db.db.prepare('SELECT COUNT(*) AS n FROM pey_orders').get().n;
  const close = () => new Promise((resolve) => server.close(() => (db.close(), resolve())));
  return { base, db, calls, post, rpc, call, webhook, orders, close };
}

test('sin token o con token equivocado: 401 y no se ejecuta nada; sin MCP_TOKEN configurado: 503', async () => {
  const t = await setup();
  try {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'crear_pedido', arguments: { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' } } };
    const sin = await t.post(body, null);
    assert.equal(sin.status, 401);
    assert.equal(sin.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await t.post(body, 'Bearer otro-token')).status, 401);
    assert.equal((await fetch(`${t.base}/mcp`)).status, 401);
    assert.equal(t.calls.createQr.length, 0);
    assert.equal(t.orders(), 0);
  } finally {
    await t.close();
  }
  const u = await setup({ token: '' });
  try {
    assert.equal((await u.post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 503);
  } finally {
    await u.close();
  }
});

test('initialize y tools/list: exactamente las cinco herramientas, con descripción y esquema', async () => {
  const t = await setup();
  try {
    const init = await t.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ghosty', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.ok(init.result.capabilities.tools);
    assert.equal((await t.post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const { tools } = (await t.rpc('tools/list')).result;
    assert.deepEqual(tools.map((tool) => tool.name), ['listar_catalogo', 'cotizar', 'crear_pedido', 'estado_pedido', 'reencolar_pedido']);
    for (const tool of tools) {
      assert.ok(tool.description.length > 40, tool.name);
      assert.equal(tool.inputSchema.type, 'object');
    }
    assert.deepEqual(tools.find((tool) => tool.name === 'crear_pedido').inputSchema.required, ['pieza', 'ghostyRef']);
    assert.equal((await t.rpc('tools/call', { name: 'marcar_pagado', arguments: {} })).error.code, -32602);
    assert.equal((await t.rpc('resources/list')).error.code, -32601);
  } finally {
    await t.close();
  }
});

test('listar_catalogo: las tres piezas de #2 con su precio', async () => {
  const t = await setup();
  try {
    const result = await t.call('listar_catalogo', {});
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent.piezas.map((p) => [p.pieza, p.precio]), [['llavero', 20], ['placa', 20], ['portatarjetas', 20]]);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  } finally {
    await t.close();
  }
});

test('listar_catalogo: la nave no aparece ni con PEY_NAVE=on (apagada en el código)', async () => {
  process.env.PEY_NAVE = 'on';
  const t = await setup();
  try {
    const result = await t.call('listar_catalogo', {});
    assert.deepEqual(result.structuredContent.piezas.map((p) => p.pieza), ['llavero', 'placa', 'portatarjetas']);
  } finally {
    delete process.env.PEY_NAVE;
    await t.close();
  }
});

test('cotizar: precio y resumen sin crear orden ni pedir QR; entrada inválida → error legible', async () => {
  const t = await setup();
  try {
    const result = await t.call('cotizar', { pieza: 'Placa', iniciales: 'fm' });
    assert.deepEqual(
      { ...result.structuredContent, resumen: undefined },
      { pieza: 'placa', iniciales: 'FM', precio: 20, moneda: 'MXN', resumen: undefined },
    );
    assert.match(result.structuredContent.resumen, /Placa con iniciales FM: \$20\.00 MXN/);
    const mala = await t.call('cotizar', { pieza: 'taza', iniciales: 'FM' });
    assert.equal(mala.isError, true);
    assert.match(mala.content[0].text, /pieza debe ser llavero\|placa\|portatarjetas/);
    const malas = await t.call('cotizar', { pieza: 'placa', iniciales: 'ABCD' });
    assert.equal(malas.isError, true);
    assert.match(malas.content[0].text, /iniciales: de 1 a 3 letras/);
    assert.equal(t.orders(), 0);
    assert.equal(t.calls.createQr.length, 0);
  } finally {
    await t.close();
  }
});

test('crear_pedido: orden con orderId, numRef y QR de CoDi; pendiente y sin trabajo de impresión', async () => {
  const t = await setup();
  try {
    const result = await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'gh', ghostyRef: 'wa:5215512345678' });
    assert.equal(result.isError, undefined);
    const data = result.structuredContent;
    assert.match(data.orderId, /^[0-9a-f-]{36}$/);
    assert.match(data.numRef, /^\d{7}$/);
    assert.equal(data.monto, 20);
    assert.equal(data.qrString, '{"TYP":20}');
    assert.deepEqual(result.content[1], { type: 'image', mimeType: 'image/png', data: QR_PNG });
    // Mismo cobro que /api/pedidos (orderService): un QR en Pey con el numRef del pedido.
    assert.equal(t.calls.createQr.length, 1);
    assert.equal(t.calls.createQr[0].numRef, data.numRef);
    const row = t.db.order(data.orderId);
    assert.equal(row.status, 'pending');
    assert.equal(row.iniciales, 'GH');
    assert.equal(row.ghosty_ref, 'wa:5215512345678');
    assert.equal(t.db.job(data.orderId), undefined);
  } finally {
    await t.close();
  }
});

test('crear_pedido con PUBLIC_URL: qrUrl público al PNG del QR y la imagen incrustada sigue en content[1]', async () => {
  const t = await setup({ publicUrl: 'https://robbie.example.com/' });
  try {
    const result = await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:5215512345678' });
    const data = result.structuredContent;
    assert.equal(data.qrUrl, `https://robbie.example.com/api/pedidos/${data.orderId}/qr.png`);
    assert.equal(JSON.parse(result.content[0].text).qrUrl, data.qrUrl);
    assert.deepEqual(result.content[1], { type: 'image', mimeType: 'image/png', data: QR_PNG });
    assert.equal(t.db.order(data.orderId).qr_string, '{"TYP":20}');
    const tool = (await t.rpc('tools/list')).result.tools.find((x) => x.name === 'crear_pedido');
    assert.match(tool.description, /qrUrl/);
  } finally {
    await t.close();
  }
});

test('crear_pedido sin PUBLIC_URL: no incluye qrUrl', async () => {
  const t = await setup({ publicUrl: '' });
  try {
    const result = await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' });
    assert.equal(result.isError, undefined);
    assert.equal('qrUrl' in result.structuredContent, false);
    assert.equal('qrUrl' in JSON.parse(result.content[0].text), false);
    assert.equal(result.content[1].type, 'image');
  } finally {
    await t.close();
  }
});

test('GET /api/pedidos/:orderId/qr.png: 200 PNG si está pendiente, 404 si no existe o no tiene QR, 410 vencido o ya pagado', async () => {
  const t = await setup({ publicUrl: 'https://robbie.example.com' });
  try {
    const { orderId, numRef, qrUrl } = (await t.call('crear_pedido', { pieza: 'placa', iniciales: 'FM', ghostyRef: 'wa:1' })).structuredContent;
    const path = new URL(qrUrl).pathname;
    const png = await fetch(`${t.base}${path}`);
    assert.equal(png.status, 200);
    assert.equal(png.headers.get('content-type'), 'image/png');
    assert.equal(png.headers.get('cache-control'), 'no-store');
    const bytes = Buffer.from(await png.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const nada = await fetch(`${t.base}/api/pedidos/no-existe/qr.png`);
    assert.equal(nada.status, 404);
    assert.equal(nada.headers.get('cache-control'), 'no-store');
    t.db.insertOrder({ orderId: 'sin-qr', numRef: '1234567', amountCents: 2000, pieza: 'llavero', iniciales: 'A', ghostyRef: 'wa:9' });
    assert.equal((await fetch(`${t.base}/api/pedidos/sin-qr/qr.png`)).status, 404);

    // Pendiente pero con el QR vencido (más de 24 h): 410.
    const vencido = (await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'V', ghostyRef: 'wa:2' })).structuredContent;
    t.db.db.prepare('UPDATE pey_orders SET created_at = ? WHERE order_id = ?').run(Date.now() - 24 * 3600 * 1000 - 1000, vencido.orderId);
    assert.equal((await fetch(`${t.base}/api/pedidos/${vencido.orderId}/qr.png`)).status, 410);

    assert.equal((await t.webhook({ type: 'codi.qr.payment_received', amount: 20, codiQrId: 'qr1', numRef, transactionId: 'TXN1' })).status, 200);
    assert.equal(t.db.order(orderId).status, 'paid');
    const pagado = await fetch(`${t.base}${path}`);
    assert.equal(pagado.status, 410);
    assert.equal(pagado.headers.get('cache-control'), 'no-store');
  } finally {
    await t.close();
  }
});

test('crear_pedido con entrada inválida: error legible y sin orden ni QR', async () => {
  const t = await setup();
  try {
    for (const args of [
      { pieza: 'taza', iniciales: 'AB', ghostyRef: 'wa:1' },
      { pieza: 'llavero', iniciales: '12', ghostyRef: 'wa:1' },
      { pieza: 'llavero', iniciales: 'ABCD', ghostyRef: 'wa:1' },
      { pieza: 'llavero', iniciales: 'AB' },
      { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'web:x' },
    ]) {
      const result = await t.call('crear_pedido', args);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(result.content[0].text, /^Entrada inválida: /);
    }
    assert.equal(t.orders(), 0);
    assert.equal(t.calls.createQr.length, 0);
  } finally {
    await t.close();
  }
  const u = await setup({ pey: false });
  try {
    const result = await u.call('crear_pedido', { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /cobro no está configurado/);
    assert.equal(u.orders(), 0);
  } finally {
    await u.close();
  }
});

test('estado_pedido: sólo { estado }; pending → paid (webhook) → imprimiendo → terminado; error y numRef inválido', async () => {
  const t = await setup();
  try {
    const { numRef, orderId } = (await t.call('crear_pedido', { pieza: 'placa', iniciales: 'FM', ghostyRef: 'wa:1' })).structuredContent;
    const estado = async () => (await t.call('estado_pedido', { numRef })).structuredContent;
    assert.deepEqual(await estado(), { estado: 'pending' });
    const result = await t.call('estado_pedido', { numRef });
    assert.deepEqual(JSON.parse(result.content[0].text), { estado: 'pending' });
    assert.equal(result.content.length, 1);

    assert.equal((await t.webhook({ type: 'codi.qr.payment_received', amount: 20, codiQrId: 'qr1', numRef, transactionId: 'TXN1' })).status, 200);
    assert.deepEqual(await estado(), { estado: 'paid' });
    assert.equal(t.db.claimNextJob('p2s').order_id, orderId);
    assert.equal(t.db.reportJob({ numRef, agent: 'p2s', estado: 'imprimiendo' }).ok, true);
    assert.deepEqual(await estado(), { estado: 'imprimiendo' });
    assert.equal(t.db.reportJob({ numRef, agent: 'p2s', estado: 'terminado' }).ok, true);
    assert.deepEqual(await estado(), { estado: 'terminado' });

    const otro = (await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'A', ghostyRef: 'wa:2' })).structuredContent;
    assert.equal((await t.webhook({ type: 'codi.qr.payment_received', amount: 20, codiQrId: 'qr2', numRef: otro.numRef, transactionId: 'TXN2' }, 'msg_2')).status, 200);
    t.db.claimNextJob('p2s');
    t.db.reportJob({ numRef: otro.numRef, agent: 'p2s', estado: 'error', motivo: 'atasco' });
    assert.deepEqual((await t.call('estado_pedido', { numRef: otro.numRef })).structuredContent, { estado: 'error' });

    for (const numRef of ['123', 'abcdefg', '']) {
      const mala = await t.call('estado_pedido', { numRef });
      assert.equal(mala.isError, true);
      assert.match(mala.content[0].text, /numRef son 7 dígitos/);
    }
    const nada = await t.call('estado_pedido', { numRef: '0000000' });
    assert.equal(nada.isError, true);
    assert.match(nada.content[0].text, /No existe/);
  } finally {
    await t.close();
  }
});

test('estado_pedido: ya terminado da las ligas sólo con el ghostyRef del pedido', async () => {
  const t = await setup({ publicUrl: 'https://t.example/' });
  try {
    const { numRef } = (await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).structuredContent;
    assert.equal((await t.webhook({ type: 'codi.qr.payment_received', amount: 20, codiQrId: 'qr1', numRef, transactionId: 'TXN1' })).status, 200);
    const { order_id: orderId } = t.db.claimNextJob('p2s');
    t.db.setJobMedia(numRef, 'foto', '/tmp/foto.jpg', 'image/jpeg');
    const estado = async (ghostyRef = 'wa:1') => (await t.call('estado_pedido', { numRef, ghostyRef })).structuredContent;
    assert.equal(t.db.reportJob({ numRef, agent: 'p2s', estado: 'imprimiendo' }).ok, true);
    assert.deepEqual(await estado(), { estado: 'imprimiendo', enVivoUrl: 'https://t.example/en-vivo' });
    assert.equal(t.db.reportJob({ numRef, agent: 'p2s', estado: 'terminado' }).ok, true);
    const liga = `https://t.example/api/print/media/${t.db.job(orderId).media_token}`;
    assert.deepEqual(await estado(), { estado: 'terminado', fotoUrl: `${liga}/foto` });
    t.db.setJobMedia(numRef, 'timelapse', '/tmp/video.mp4', 'video/mp4');
    assert.deepEqual(await estado(), { estado: 'terminado', fotoUrl: `${liga}/foto`, timelapseUrl: `${liga}/timelapse` });
    assert.deepEqual(await estado('wa:2'), { estado: 'terminado' });
    assert.deepEqual((await t.call('estado_pedido', { numRef })).structuredContent, { estado: 'terminado' });
  } finally {
    await t.close();
  }
});

test('reencolar_pedido: sólo error con el ghostyRef del pedido → en_cola y motivo limpio; ajeno o ausente → isError sin cambios', async () => {
  const t = await setup();
  try {
    const { numRef, orderId } = (await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).structuredContent;
    assert.equal((await t.webhook({ type: 'codi.qr.payment_received', amount: 20, codiQrId: 'qr1', numRef, transactionId: 'TXN1' })).status, 200);
    t.db.claimNextJob('p2s');
    assert.equal(t.db.reportJob({ numRef, agent: 'p2s', estado: 'error', motivo: 'atasco' }).ok, true);

    for (const args of [{ numRef, ghostyRef: 'wa:2' }, { numRef }]) {
      const r = await t.call('reencolar_pedido', args);
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /No autorizado/);
      assert.equal(t.db.job(orderId).estado, 'error');
    }

    const ok = await t.call('reencolar_pedido', { numRef, ghostyRef: 'wa:1' });
    assert.notEqual(ok.isError, true);
    assert.equal(ok.structuredContent.estado, 'en_cola');
    const job = t.db.job(orderId);
    assert.equal(job.estado, 'en_cola');
    assert.equal(job.motivo, null);
    assert.equal(job.claimed_by, null);
    assert.equal(job.finished_at, null);
    assert.deepEqual((await t.call('estado_pedido', { numRef })).structuredContent, { estado: 'paid' });
  } finally {
    await t.close();
  }
});

test('reencolar_pedido: éxito avisa en_cola una vez al ghostyRef del pedido; ajeno no avisa', async () => {
  const t = await setup();
  try {
    const { numRef, orderId } = (await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).structuredContent;
    assert.equal((await t.webhook({ type: 'codi.qr.payment_received', amount: 20, codiQrId: 'qr1', numRef, transactionId: 'TXN1' })).status, 200);
    t.db.claimNextJob('p2s');
    assert.equal(t.db.reportJob({ numRef, agent: 'p2s', estado: 'error', motivo: 'atasco' }).ok, true);

    const ajeno = await t.call('reencolar_pedido', { numRef, ghostyRef: 'wa:2' });
    assert.equal(ajeno.isError, true);
    await new Promise((r) => setImmediate(r));
    assert.equal(t.calls.mcpNotify.length, 0);

    const ok = await t.call('reencolar_pedido', { numRef, ghostyRef: 'wa:1' });
    assert.notEqual(ok.isError, true);
    await new Promise((r) => setImmediate(r));
    assert.equal(t.calls.mcpNotify.length, 1);
    const [m] = t.calls.mcpNotify;
    assert.equal(m.ghostyRef, 'wa:1');
    assert.equal(m.aviso.tipo, 'en_cola');
    assert.equal(m.aviso.folio, numRef);
    assert.equal(t.db.job(orderId).estado, 'en_cola');
  } finally {
    await t.close();
  }
});

test('reencolar_pedido: imprimiendo o terminado → isError; numRef inexistente → isError', async () => {
  const t = await setup();
  try {
    const { numRef, orderId } = (await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1' })).structuredContent;
    assert.equal((await t.webhook({ type: 'codi.qr.payment_received', amount: 20, codiQrId: 'qr1', numRef, transactionId: 'TXN1' })).status, 200);
    t.db.claimNextJob('p2s');
    assert.equal(t.db.reportJob({ numRef, agent: 'p2s', estado: 'imprimiendo' }).ok, true);
    const imp = await t.call('reencolar_pedido', { numRef, ghostyRef: 'wa:1' });
    assert.equal(imp.isError, true);
    assert.match(imp.content[0].text, /imprimiendo/);
    assert.equal(t.db.job(orderId).estado, 'imprimiendo');

    assert.equal(t.db.reportJob({ numRef, agent: 'p2s', estado: 'terminado' }).ok, true);
    const ter = await t.call('reencolar_pedido', { numRef, ghostyRef: 'wa:1' });
    assert.equal(ter.isError, true);
    assert.match(ter.content[0].text, /terminado/);
    assert.equal(t.db.job(orderId).estado, 'terminado');

    const nada = await t.call('reencolar_pedido', { numRef: '0000000', ghostyRef: 'wa:1' });
    assert.equal(nada.isError, true);
  } finally {
    await t.close();
  }
});

test('ninguna herramienta marca pagado ni encola impresión, aunque se lo pidan en los argumentos', async () => {
  const t = await setup();
  try {
    const { orderId, numRef } = (await t.call('crear_pedido', { pieza: 'llavero', iniciales: 'AB', ghostyRef: 'wa:1', status: 'paid', estado: 'imprimiendo' })).structuredContent;
    await t.call('cotizar', { pieza: 'llavero', iniciales: 'AB', status: 'paid' });
    await t.call('estado_pedido', { numRef, estado: 'paid' });
    await t.call('listar_catalogo', { numRef });
    assert.equal(t.db.order(orderId).status, 'pending');
    assert.equal(t.db.order(orderId).transaction_id, null);
    assert.equal(t.db.job(orderId), undefined);
    assert.equal(t.calls.notify.length, 0);
    assert.deepEqual(TOOLS.map((tool) => tool.name).filter((name) => /pag|imprim|webhook/.test(name)), []);
  } finally {
    await t.close();
  }
});

test('crear_pedido con ghostyRef wa:<teléfono> → pago → el aviso de entrada lleva ese ghostyRef y el folio', async () => {
  const { notifierFromEnv } = await import('../server/ghosty-hook.mjs');
  const db = new PeyDb(':memory:');
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    return new Response(JSON.stringify({ event: { id: 'evt_1' } }), { status: 202, headers: { 'Content-Type': 'application/json' } });
  };
  const env = { GHOSTY_INBOUND_HOOK_URL: 'https://hooks.example/api/hooks/in/ghk_x' };
  const notify = notifierFromEnv({ env, fetchImpl, log: quiet });
  const pey = {
    async createQr() {
      return { id: 'qr1', qrString: '{"TYP":20}', qrImage: QR_PNG };
    },
    async getTransaction(id) {
      const order = db.db.prepare('SELECT amount_cents FROM pey_orders LIMIT 1').get();
      return { id, status: 'PAID', amount: order.amount_cents / 100 };
    },
  };
  const app = express()
    .use(pedidosMcpRouter({ db: () => db, pey, token: MCP_TOKEN, log: quiet }))
    .use(peyRouter({ db: () => db, pey, notify, pedidosToken: 'x', webhookSecret: SECRET, log: quiet }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const rpc = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${MCP_TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'crear_pedido', arguments: { pieza: 'llavero', iniciales: 'IF', ghostyRef: 'wa:5215550001111' } } }),
    });
    const result = (await rpc.json()).result;
    assert.ok(!result.isError, JSON.stringify(result));
    const { numRef } = result.structuredContent;
    assert.match(numRef, /^\d{7}$/);

    const raw = JSON.stringify({ type: 'codi.qr.payment_received', transactionId: 'tx_1', numRef });
    const ts = Math.floor(Date.now() / 1000);
    const res = await fetch(`${base}/api/pey/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'webhook-id': 'msg_1', 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${signWebhook(SECRET, 'msg_1', ts, raw)}` },
      body: raw,
    });
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].init.headers['Idempotency-Key'], `${numRef}-paid`);
    assert.deepEqual(JSON.parse(fetchCalls[0].init.body), { ghostyRef: 'wa:5215550001111', status: 'paid', numRef });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
