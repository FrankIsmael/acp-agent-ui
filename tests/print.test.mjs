import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { runOnce } from '../print-agent/src/agent.mjs';
import { createApi } from '../print-agent/src/api.mjs';
import { stubModels } from '../print-agent/src/models.mjs';
import { SimulatedPrinter } from '../print-agent/src/simulator.mjs';
import { PeyDb } from '../server/pey-db.mjs';
import { peyRouter, signWebhook } from '../server/pey-orders.mjs';
import { parseAgentTokens, printRouter } from '../server/print-jobs.mjs';
import { SIM_AGENT, simulateOnce, simulatorAgent, simulatorEnabled } from '../server/print-sim.mjs';

// Avisos finales (terminado/error/paid); el de «imprimiendo» se cuenta aparte.
const finales = (sent) => sent.filter((m) => m.aviso?.tipo !== "imprimiendo");
const TOKEN = 'token-de-pedidos-123';
const SECRET = `whsec_${Buffer.from('secreto-de-pey-para-pruebas').toString('base64')}`;
const AGENT = 'token-agente-mac';
const quiet = { warn() {}, error() {}, log() {} };

async function setup({ txStatus = 'PAID', notify, staleMs = 300_000, agentTokens = parseAgentTokens(`mac:${AGENT},mini:token-agente-mini`), publicUrl = 'https://tienda.example', simulatedAgents = [] } = {}) {
  const db = new PeyDb(':memory:');
  const sent = [];
  const send = notify ?? (async (message) => sent.push(message));
  let status = txStatus;
  const pey = {
    async createQr() {
      return { id: `qr${Math.random()}`, qrString: '{}', qrImage: Buffer.from('x').toString('base64') };
    },
    async getTransaction(id) {
      const order = db.db.prepare('SELECT amount_cents FROM pey_orders ORDER BY created_at DESC LIMIT 1').get();
      return { id, status, amount: order.amount_cents / 100 };
    },
  };
  const print = printRouter({ db: () => db, notify: send, pedidosToken: TOKEN, agentTokens, mediaDir: join(mkdtempSync(join(tmpdir(), 'media-')), '.data', 'print-media'), publicUrl, staleMs, simulatedAgents, log: quiet });
  const app = express()
    .use(peyRouter({ db: () => db, pey, notify: async () => {}, pedidosToken: TOKEN, webhookSecret: SECRET, log: quiet }))
    .use(print);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token = TOKEN) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body ?? {}) });
  const newOrder = async (body = { pieza: 'llavero', iniciales: 'ab', ghostyRef: 'g-1' }) => (await post('/api/pedidos', body)).json();
  const webhook = (order, { id = 'msg_1', ts = Math.floor(Date.now() / 1000), secret = SECRET, transactionId = 'tx_1' } = {}) => {
    const raw = JSON.stringify({ type: 'codi.qr.payment_received', transactionId, numRef: order.numRef });
    return fetch(`${base}/api/pey/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${signWebhook(secret, id, ts, raw)}` },
      body: raw,
    });
  };
  const agent = (path, body, token = AGENT) => post(path, body, token);
  const jobs = () => db.db.prepare('SELECT * FROM print_jobs').all();
  const close = () => new Promise((resolve) => server.close(() => (db.close(), resolve())));
  return { db, base, sent, post, newOrder, webhook, agent, jobs, close, print, setStatus: (v) => (status = v) };
}

test('un pedido pendiente no crea trabajo: webhook inválido, vencido o sin PAID', async () => {
  const t = await setup({ txStatus: 'PENDING' });
  const order = await t.newOrder();
  assert.equal((await t.webhook(order, { secret: `whsec_${Buffer.from('otro').toString('base64')}` })).status, 401);
  assert.equal((await t.webhook(order, { id: 'msg_2', ts: Math.floor(Date.now() / 1000) - 3600 })).status, 401);
  assert.equal((await t.webhook(order, { id: 'msg_3' })).status, 503); // Pey dice PENDING
  assert.equal(t.jobs().length, 0);
  assert.equal((await t.agent('/api/agent/jobs/next')).status, 204);
  await t.close();
});

test('al pasar a paid se crea UN trabajo con numRef de folio; webhook o numRef repetido no duplican', async () => {
  const t = await setup();
  const order = await t.newOrder();
  assert.equal((await t.webhook(order)).status, 200);
  assert.equal((await t.webhook(order)).status, 200); // mismo webhook
  assert.equal((await t.webhook(order, { id: 'msg_2' })).status, 200); // otro webhook, mismo pago
  assert.equal((await t.webhook(order, { id: 'msg_3', transactionId: 'tx_2' })).status, 200); // otro pago al mismo QR
  const jobs = t.jobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].num_ref, order.numRef);
  assert.equal(jobs[0].estado, 'en_cola');
  assert.equal(jobs[0].pieza, 'llavero');
  assert.equal(jobs[0].iniciales, 'AB');
  // Un numRef ya usado por un pedido pagado no se vuelve a asignar.
  assert.equal(t.db.numRefTaken(order.numRef), true);
  // Y aunque llegara a repetirse, la base no admite dos trabajos con el mismo folio.
  assert.throws(() => t.db.db.prepare("INSERT INTO print_jobs (num_ref, order_id, pieza, iniciales, ghosty_ref, created_at, media_token) VALUES (?, 'otro', 'llavero', 'A', 'g', 1, 't')").run(order.numRef));
  await t.close();
});

test('el estado se consulta por orden (orderId o numRef) con el token de pedidos', async () => {
  const t = await setup();
  const order = await t.newOrder();
  const get = (ref, token = TOKEN) => fetch(`${t.base}/api/print/jobs/${ref}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await get(order.orderId)).status, 404); // pendiente: sin trabajo
  await t.webhook(order);
  assert.equal((await get('x', 'malo')).status, 401);
  for (const ref of [order.orderId, order.numRef]) {
    const body = await (await get(ref)).json();
    assert.equal(body.estado, 'en_cola');
    assert.equal(body.numRef, order.numRef);
  }
  await t.close();
});

test('el agente toma, imprime y termina: aviso «Tu llavero AB está lista» con foto y timelapse', async () => {
  const t = await setup();
  const order = await t.newOrder();
  await t.webhook(order);
  const api = createApi({ baseUrl: t.base, token: AGENT });
  const printer = new SimulatedPrinter({ ticks: 2 });
  const job = await runOnce({ api, printer, models: stubModels(), log: quiet, sleep: async () => {} });
  assert.equal(job.numRef, order.numRef);
  assert.deepEqual(printer.started.map((s) => [s.pieza, s.iniciales]), [['llavero', 'AB']]);
  const row = t.jobs()[0];
  assert.equal(row.estado, 'terminado');
  assert.ok(row.foto_path && row.timelapse_path);
  assert.equal(finales(t.sent).length, 1);
  assert.equal(finales(t.sent)[0].ghostyRef, 'g-1');
  const [first, ...links] = finales(t.sent)[0].text.split('\n');
  assert.equal(first, 'Tu llavero AB está lista');
  assert.equal(links.length, 2);
  // El enlace del cliente sirve la foto sin credenciales.
  const url = links[0].replace('Foto: https://tienda.example', t.base);
  const photo = await fetch(url);
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get('content-type'), 'image/jpeg');
  assert.equal((await fetch(url.replace(/[0-9a-f]{36}/, 'a'.repeat(36)))).status, 404);
  // Sin más trabajos.
  assert.equal(await runOnce({ api, printer, models: stubModels(), log: quiet }), null);
  await t.close();
});

test('si la impresora falla queda en error con motivo, el cliente recibe aviso y no se reintenta', async () => {
  const t = await setup();
  const order = await t.newOrder();
  await t.webhook(order);
  const api = createApi({ baseUrl: t.base, token: AGENT });
  const printer = new SimulatedPrinter({ fail: 'start' });
  await runOnce({ api, printer, models: stubModels(), log: quiet });
  const row = t.jobs()[0];
  assert.equal(row.estado, 'error');
  assert.match(row.motivo, /no aceptó el trabajo/);
  assert.equal(finales(t.sent).length, 1);
  assert.match(finales(t.sent)[0].text, /No pudimos imprimir tu llavero AB/);
  assert.match(finales(t.sent)[0].text, new RegExp(order.numRef));
  // Ni otro agente ni el mismo lo vuelven a tomar; un reporte tardío no lo revive.
  assert.equal((await t.agent('/api/agent/jobs/next', {}, 'token-agente-mini')).status, 204);
  assert.equal((await t.agent('/api/agent/jobs/next')).status, 204);
  assert.equal((await t.agent(`/api/agent/jobs/${order.numRef}/estado`, { estado: 'terminado' })).status, 409);
  assert.equal(printer.started.length, 0);
  await t.close();
});

test('impresora que no responde: error con motivo (no se queda colgado ni en bucle)', async () => {
  const t = await setup();
  await t.webhook(await t.newOrder());
  const api = createApi({ baseUrl: t.base, token: AGENT });
  await runOnce({ api, printer: new SimulatedPrinter({ fail: 'unreachable' }), models: stubModels(), log: quiet, sleep: async () => {} });
  assert.equal(t.jobs()[0].estado, 'error');
  assert.match(t.jobs()[0].motivo, /no responde/);
  await t.close();
});

test('dos agentes pidiendo a la vez nunca toman el mismo trabajo', async () => {
  const t = await setup();
  await t.webhook(await t.newOrder());
  const results = await Promise.all([
    t.agent('/api/agent/jobs/next'),
    t.agent('/api/agent/jobs/next', {}, 'token-agente-mini'),
    t.agent('/api/agent/jobs/next'),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 204, 204]);
  await t.close();
});

test('rutas del agente: sin tokens 503, token malo 401, trabajo ajeno 403, estado inválido 400', async () => {
  const none = await setup({ agentTokens: [] });
  assert.equal((await none.agent('/api/agent/jobs/next')).status, 503);
  await none.close();

  const t = await setup();
  const order = await t.newOrder();
  await t.webhook(order);
  assert.equal((await t.agent('/api/agent/jobs/next', {}, 'malo')).status, 401);
  assert.equal((await t.post('/api/agent/jobs/next')).status, 401); // el token de pedidos no es de agente
  assert.equal((await t.agent('/api/agent/jobs/next')).status, 200);
  assert.equal((await t.agent(`/api/agent/jobs/${order.numRef}/estado`, { estado: 'terminado' }, 'token-agente-mini')).status, 403);
  assert.equal((await t.agent(`/api/agent/jobs/${order.numRef}/estado`, { estado: 'en_cola' })).status, 400);
  assert.equal((await t.agent('/api/agent/jobs/0000000/estado', { estado: 'imprimiendo' })).status, 404);
  await t.close();
});

test('un trabajo tomado sin imprimir vuelve a la cola; uno que ya imprimía pasa a error con aviso', async () => {
  const t = await setup({ staleMs: 20 });
  const a = await t.newOrder();
  await t.webhook(a);
  assert.equal((await t.agent('/api/agent/jobs/next')).status, 200);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await t.agent('/api/agent/jobs/next', {}, 'token-agente-mini')).status, 200); // se la llevó el otro agente
  const second = (await t.agent(`/api/agent/jobs/${a.numRef}/estado`, { estado: 'imprimiendo' }, 'token-agente-mini')).status;
  assert.equal(second, 200);
  await new Promise((r) => setTimeout(r, 40));
  const failed = await t.print.sweep();
  assert.equal(failed.length, 1);
  assert.equal(t.jobs()[0].estado, 'error');
  assert.match(t.jobs()[0].motivo, /dejó de reportar/);
  assert.equal(finales(t.sent).length, 1);
  assert.equal((await t.agent('/api/agent/jobs/next')).status, 204); // no se reimprime solo
  await t.close();
});

test('si el aviso al cliente falla, el trabajo igual queda terminado', async () => {
  const t = await setup({ notify: async () => Promise.reject(new Error('Ghosty caído')) });
  const order = await t.newOrder();
  await t.webhook(order);
  await runOnce({ api: createApi({ baseUrl: t.base, token: AGENT }), printer: new SimulatedPrinter({ photo: false, timelapse: false }), models: stubModels(), log: quiet, sleep: async () => {}, timelapseWaitMs: 0 });
  assert.equal(t.jobs()[0].estado, 'terminado');
  assert.equal(t.jobs()[0].notified_at, null);
  await t.close();
});

test('subida de medios: tipo y tamaño validados, sólo el agente dueño del trabajo', async () => {
  const t = await setup();
  const order = await t.newOrder();
  await t.webhook(order);
  await t.agent('/api/agent/jobs/next');
  const put = (kind, body, type, token = AGENT) =>
    fetch(`${t.base}/api/agent/jobs/${order.numRef}/media/${kind}`, { method: 'PUT', headers: { 'Content-Type': type, Authorization: `Bearer ${token}` }, body });
  assert.equal((await put('foto', Buffer.from('jpg'), 'text/html')).status, 415);
  assert.equal((await put('foto', Buffer.from('jpg'), 'image/jpeg', 'token-agente-mini')).status, 403);
  assert.equal((await put('../x', Buffer.from('jpg'), 'image/jpeg')).status, 404);
  assert.equal((await put('foto', Buffer.from('jpg'), 'image/jpeg')).status, 200);
  assert.equal(readFileSync(t.jobs()[0].foto_path, 'utf8'), 'jpg');
  // La carpeta real es `.data/…`: la liga del cliente tiene que servirla aunque empiece con punto.
  const served = await fetch(`${t.base}/api/print/media/${t.jobs()[0].media_token}/foto`);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), 'jpg');
  await t.close();
});

test('parseAgentTokens ignora renglones vacíos o sin token', () => {
  assert.deepEqual(parseAgentTokens(' a:1 , b:x:y,,c:,:d'), [{ name: 'a', token: '1' }, { name: 'b', token: 'x:y' }]);
});

test('simulador interno: apagado por default, sólo con PRINT_SIMULATOR=on', () => {
  assert.equal(simulatorEnabled({}), false);
  assert.equal(simulatorEnabled({ PRINT_AGENT_TOKENS: '' }), false);
  assert.equal(simulatorEnabled({ PRINT_SIMULATOR: 'off' }), false);
  assert.equal(simulatorEnabled({ PRINT_SIMULATOR: 'yes' }), false);
  assert.equal(simulatorEnabled({ PRINT_SIMULATOR: 'on' }), true);
  assert.equal(simulatorEnabled({ PRINT_SIMULATOR: ' ON ', PRINT_AGENT_TOKENS: 'mac:x' }), true);
  const a = simulatorAgent();
  const b = simulatorAgent();
  assert.equal(a.name, SIM_AGENT);
  assert.match(a.token, /^[0-9a-f]{64}$/);
  assert.notEqual(a.token, b.token);
});

test('simulador interno: pago → trabajo → terminado, un aviso que dice «impresión simulada»; otro token sigue sin entrar', async () => {
  const sim = simulatorAgent();
  const s = await setup({ agentTokens: [sim], simulatedAgents: [sim.name] });
  try {
    assert.equal(await simulateOnce({ baseUrl: s.base, token: sim.token, printMs: 0, log: quiet }), null);
    const order = await s.newOrder();
    assert.equal((await s.webhook(order)).status, 200);
    assert.equal(await simulateOnce({ baseUrl: s.base, token: sim.token, printMs: 0, log: quiet }), order.numRef);
    const [job] = s.jobs();
    assert.equal(job.estado, 'terminado');
    assert.equal(job.claimed_by, SIM_AGENT);
    assert.equal(finales(s.sent).length, 1);
    assert.equal(finales(s.sent)[0].text, `Tu llavero AB está lista (impresión simulada, folio ${order.numRef})`);
    assert.equal(await simulateOnce({ baseUrl: s.base, token: sim.token, printMs: 0, log: quiet }), null);
    assert.equal((await s.agent('/api/agent/jobs/next', {}, 'otro-token')).status, 401);
  } finally {
    await s.close();
  }
});

test('al empezar a imprimir el cliente recibe un solo aviso «imprimiendo»', async () => {
  const t = await setup();
  const order = await t.newOrder();
  await t.webhook(order);
  const { numRef } = await (await t.agent('/api/agent/jobs/next')).json();
  assert.equal((await t.agent(`/api/agent/jobs/${numRef}/estado`, { estado: 'imprimiendo' })).status, 200);
  assert.equal((await t.agent(`/api/agent/jobs/${numRef}/estado`, { estado: 'imprimiendo' })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const avisos = t.sent.filter((m) => m.aviso.tipo === 'imprimiendo');
  assert.equal(avisos.length, 1);
  assert.match(avisos[0].text, /Ya estamos imprimiendo tu llavero AB/);
  await t.close();
});

test('el reporte final del agente responde sin esperar el aviso al cliente (segundo plano)', async () => {
  const sent = [];
  const t = await setup({ notify: (message) => (sent.push(message), new Promise(() => {})) });
  const order = await t.newOrder();
  await t.webhook(order);
  const { numRef } = await (await t.agent('/api/agent/jobs/next')).json();
  assert.equal((await t.agent(`/api/agent/jobs/${numRef}/estado`, { estado: 'imprimiendo' })).status, 200);
  const done = await Promise.race([
    t.agent(`/api/agent/jobs/${numRef}/estado`, { estado: 'terminado' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('el reporte esperó al aviso')), 2000)),
  ]);
  assert.equal(done.status, 200);
  assert.equal(finales(sent).length, 1);
  assert.deepEqual(finales(sent)[0].aviso, { tipo: 'terminado', folio: numRef, pieza: 'llavero', simulado: false });
  await t.close();
});

test('el barrido de trabajos vencidos no deja colgado el poll del agente si el aviso no resuelve', async () => {
  const sent = [];
  const t = await setup({ staleMs: 20, notify: (message) => (sent.push(message), new Promise(() => {})) });
  const order = await t.newOrder();
  await t.webhook(order);
  const { numRef } = await (await t.agent('/api/agent/jobs/next')).json();
  assert.equal((await t.agent(`/api/agent/jobs/${numRef}/estado`, { estado: 'imprimiendo' })).status, 200);
  await new Promise((r) => setTimeout(r, 40));
  const next = await Promise.race([
    t.agent('/api/agent/jobs/next'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('el poll esperó al aviso')), 2000)),
  ]);
  assert.equal(next.status, 204);
  assert.equal(t.jobs()[0].estado, 'error');
  assert.equal(sent.at(-1).aviso.tipo, 'error');
  await t.close();
});

test('sin agentes ni simulador, un pedido pagado se queda en_cola y no se avisa «lista»', async () => {
  const s = await setup({ agentTokens: [] });
  try {
    const order = await s.newOrder();
    assert.equal((await s.webhook(order)).status, 200);
    await s.print.sweep();
    const [job] = s.jobs();
    assert.equal(job.estado, 'en_cola');
    assert.equal(job.claimed_by, null);
    assert.equal(s.sent.length, 0);
  } finally {
    await s.close();
  }
});
