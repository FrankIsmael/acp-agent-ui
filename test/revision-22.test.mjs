// Revisión del pendiente #22 (ghosty-dev-revisor): intenta romper el aviso board-reply.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { PeyDb } from '../server/pey-db.mjs';
import { peyRouter, signWebhook } from '../server/pey-orders.mjs';
import { parseAgentTokens, printRouter } from '../server/print-jobs.mjs';
import { MAX_DIRECTIVE, boardReplyNotifier, directiveFor, ghostyOAuth, notifierFromEnv } from '../server/ghosty-board.mjs';

const TOKEN = 'token-de-pedidos-rev';
const SECRET = `whsec_${Buffer.from('secreto-rev-22').toString('base64')}`;
const AGENT = 'token-agente-rev';
const REFRESH_SECRET = 'rt-SECRETO-0';
const ACCESS_SECRET = 'at-SECRETO';
const PHONE_REF = 'wa:5215550001111';
const INICIALES = 'QZX';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const silent = { log() {}, warn() {}, error() {} };

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    // Igual que fetch real: la URL pasa por el parser WHATWG.
    const parsed = new URL(url);
    calls.push({ url: String(url), href: parsed.href, init });
    const handler = routes.find(([match]) => parsed.pathname.includes(match))?.[1];
    if (!handler) throw new Error(`ruta no simulada: ${parsed.pathname}`);
    return handler({ url: parsed, init, calls });
  };
  fn.calls = calls;
  return fn;
}

const memStore = (initial = REFRESH_SECRET) => {
  const state = { token: initial, writes: [] };
  return { get: () => state.token, set: (t) => { state.token = t; state.writes.push(t); }, state };
};

const rotatingToken = (expiresIn = 3600) => {
  let n = 0;
  return [
    '/oauth2/token',
    () => {
      n += 1;
      return json(200, { access_token: `${ACCESS_SECRET}-${n}`, refresh_token: `rt-${n}`, expires_in: expiresIn });
    },
  ];
};

const usedRefreshTokens = (fetchImpl) =>
  fetchImpl.calls.filter((c) => c.url.includes('/oauth2/token')).map((c) => new URLSearchParams(c.init.body).get('refresh_token'));

const board = (replyHandler, { store = memStore(), tokenRoute = rotatingToken(), log = silent } = {}) => {
  const fetchImpl = fakeFetch([tokenRoute, ['/reply', replyHandler]]);
  const auth = ghostyOAuth({ clientId: 'cid', store, fetchImpl });
  const notify = boardReplyNotifier({ agentId: 'agent-1', auth, fetchImpl, log });
  return { fetchImpl, auth, notify, store };
};

const aviso = { tipo: 'pagado', folio: '1234567', pieza: 'llavero' };

// ---------- 1. ref codificado en la URL (parsing diferencial contra el parser WHATWG de fetch) ----------

const REFS = [
  'wa:5212331293536', '+52 1 233 129 3536', '5212331293536', 'card_01HXYZ', 'ABC-123',
  'a/b', 'a/../../x', '../otro', '?x=1', '#frag', '%2e%2e', '%2F', 'a b', 'ñandú', '😀', 'a\\b',
  'x'.repeat(200), '.', '..', '...', ' .. ', './.',
];

// «.» y «..» no son conversaciones: se rechazan antes de llamar a Ghosty (fetch resolvería el segmento).
for (const ref of ['.', '..']) {
  test(`ref ${JSON.stringify(ref)} se rechaza sin llamar a Ghosty`, async () => {
    const { notify, fetchImpl } = board(() => json(200, {}));
    await assert.rejects(notify({ ghostyRef: ref, text: 'Pago confirmado', aviso }), /referencia de conversación inválida/);
    assert.equal(fetchImpl.calls.length, 0);
  });
}

for (const ref of REFS.filter((r) => r !== '.' && r !== '..')) {
  test(`ref ${JSON.stringify(ref.length > 20 ? `${ref.slice(0, 10)}…(${ref.length})` : ref)} llega intacto como un solo segmento de la conversación`, async () => {
    const { notify, fetchImpl } = board(() => json(200, {}));
    await notify({ ghostyRef: ref, text: 'Pago confirmado', aviso });
    const reply = fetchImpl.calls.find((c) => !c.url.includes('/oauth2/token'));
    assert.ok(reply, 'no hubo llamada de reply');
    const path = new URL(reply.href).pathname;
    const prefix = '/api/v2/agents/agent-1/board/conversations/';
    assert.ok(path.startsWith(prefix) && path.endsWith('/reply'), `fetch pega a otra ruta: ${path}`);
    const segment = path.slice(prefix.length, -'/reply'.length);
    assert.ok(segment && !segment.includes('/'), `el ref se partió o se perdió: «${segment}» (${path})`);
    assert.equal(decodeURIComponent(segment), ref);
  });
}

// ---------- 2. directive: tamaño y contenido ----------

const AVISOS = {
  'sin aviso': undefined,
  'aviso null': null,
  'aviso vacío': {},
  'tipo desconocido': { tipo: '<script>', folio: '1', pieza: 'x' },
  'pieza enorme': { tipo: 'pagado', folio: '1', pieza: 'p'.repeat(5000) },
  'folio enorme': { tipo: 'error', folio: '9'.repeat(100_000), pieza: 'placa' },
  '500 ligas': { tipo: 'terminado', folio: '1', pieza: 'placa', ligas: Array.from({ length: 500 }, (_, i) => `https://t.example/${i}`) },
  'liga enorme': { tipo: 'terminado', folio: '1', pieza: 'placa', ligas: [`https://t.example/${'a'.repeat(5000)}`] },
  'emojis': { tipo: 'terminado', folio: '😀'.repeat(600), pieza: 'llavero' },
};

for (const [name, value] of Object.entries(AVISOS)) {
  test(`directive con ${name}: es texto y no pasa de 1000 caracteres`, () => {
    const d = directiveFor(value);
    assert.equal(typeof d, 'string');
    assert.ok(d.length > 0 && d.length <= MAX_DIRECTIVE, `mide ${d.length}`);
  });
}

test('directive sólo comparte ligas http(s): javascript:, data: y no-strings se descartan', () => {
  const d = directiveFor({ tipo: 'terminado', folio: '1', pieza: 'placa', ligas: ['javascript:alert(1)', 'data:text/html,x', 42, null, { href: 'https://x' }, 'https://ok.example/f'] });
  assert.ok(!/javascript:|data:|\[object/.test(d), d);
  assert.match(d, /https:\/\/ok\.example\/f/);
});

test('directive cortado a la mitad de un emoji sigue siendo UTF-16 válido', { todo: 'pendiente nuevo sugerido: folio y pieza reales no traen emojis' }, () => {
  for (let pad = 1; pad < 5; pad += 1) {
    const d = directiveFor({ tipo: 'pagado', folio: 'a'.repeat(pad) + '😀'.repeat(600), pieza: 'llavero' });
    assert.ok(d.isWellFormed(), `queda un surrogate suelto con pad=${pad}`);
  }
});

// ---------- 3. OAuth: rotación, caché y fallos ----------

test('cadena de 5 avisos con 401 en cada uno: cada canje usa el último refresh guardado', async () => {
  let replies = 0;
  const { notify, fetchImpl, store } = board(() => (++replies % 2 === 1 ? json(401, {}) : json(200, {})));
  for (let i = 0; i < 5; i += 1) await notify({ ghostyRef: `r${i}`, aviso });
  assert.deepEqual(usedRefreshTokens(fetchImpl), [REFRESH_SECRET, 'rt-1', 'rt-2', 'rt-3', 'rt-4', 'rt-5']);
  assert.equal(store.state.token, 'rt-6');
});

test('dos avisos simultáneos con 401: ningún canje reusa un refresh token ya gastado', async () => {
  let replies = 0;
  const { notify, fetchImpl } = board(() => (++replies <= 2 ? json(401, {}) : json(200, {})));
  await Promise.all([notify({ ghostyRef: '1', aviso }), notify({ ghostyRef: '2', aviso })]);
  const used = usedRefreshTokens(fetchImpl);
  assert.equal(new Set(used).size, used.length, `refresh reusado: ${used}`);
});

test('20 avisos simultáneos en frío: un solo canje', async () => {
  const { notify, fetchImpl } = board(() => json(200, {}));
  await Promise.all(Array.from({ length: 20 }, (_, i) => notify({ ghostyRef: String(i), aviso })));
  assert.equal(usedRefreshTokens(fetchImpl).length, 1);
});

test('el access token se reutiliza mientras no caduca y se renueva al caducar (reloj simulado)', async () => {
  let clock = 0;
  const store = memStore();
  const fetchImpl = fakeFetch([rotatingToken()]);
  const auth = ghostyOAuth({ clientId: 'cid', store, fetchImpl, now: () => clock });
  const a = await auth.accessToken();
  clock += 30 * 60 * 1000;
  assert.equal(await auth.accessToken(), a);
  clock += 30 * 60 * 1000;
  assert.notEqual(await auth.accessToken(), a);
  assert.equal(store.state.token, 'rt-2');
});

for (const expiresIn of [0, -5, 'abc', null]) {
  test(`expires_in ${JSON.stringify(expiresIn)}: no rompe y el token se puede usar`, async () => {
    const fetchImpl = fakeFetch([rotatingToken(expiresIn)]);
    const auth = ghostyOAuth({ clientId: 'cid', store: memStore(), fetchImpl });
    assert.equal(await auth.accessToken(), `${ACCESS_SECRET}-1`);
  });
}

const badTokenResponses = [
  ['200 sin access_token', () => json(200, { refresh_token: 'rt-nuevo' })],
  ['200 con HTML', () => new Response('<html>oops</html>', { status: 200 })],
  ['200 vacío', () => new Response('', { status: 200 })],
  ['500', () => json(500, { error: 'server_error' })],
  ['400 invalid_grant', () => json(400, { error: 'invalid_grant', refresh_token_echo: REFRESH_SECRET })],
  ['red caída', () => { throw new TypeError('fetch failed'); }],
];

for (const [name, handler] of badTokenResponses) {
  test(`canje con ${name}: rechaza, no guarda un refresh y el error no trae secretos`, async () => {
    const store = memStore();
    const { notify } = board(() => json(200, {}), { store, tokenRoute: ['/oauth2/token', handler] });
    await assert.rejects(notify({ ghostyRef: '1', aviso }), (error) => {
      assert.ok(!error.message.includes(REFRESH_SECRET), error.message);
      return true;
    });
    assert.deepEqual(store.state.writes, []);
  });
}

test('sin refresh token ni client id: error claro, sin llamar a Ghosty', async () => {
  for (const [clientId, token, re] of [[undefined, 'rt', /GHOSTY_OAUTH_CLIENT_ID/], ['cid', undefined, /refresh token/], ['cid', '', /refresh token/]]) {
    const fetchImpl = fakeFetch([]);
    const auth = ghostyOAuth({ clientId, store: { get: () => token, set() {} }, fetchImpl });
    await assert.rejects(auth.accessToken(), re);
    assert.equal(fetchImpl.calls.length, 0);
  }
});

test('el client_secret y el refresh van en el body del canje, no en la URL', async () => {
  const fetchImpl = fakeFetch([rotatingToken()]);
  const auth = ghostyOAuth({ clientId: 'cid', clientSecret: 'cid-secret', store: memStore(), fetchImpl });
  await auth.accessToken();
  const call = fetchImpl.calls[0];
  assert.ok(!call.href.includes('cid-secret') && !call.href.includes(REFRESH_SECRET));
  assert.equal(new URLSearchParams(call.init.body).get('client_secret'), 'cid-secret');
});

// ---------- 4. respuestas del reply ----------

const replyCases = [
  ['409 reply_failed', () => json(409, { error: 'reply_failed' }), /409 reply_failed/],
  ['409 reply_failed con message', () => json(409, { error: 'reply_failed', message: 'el número lo contesta otro agente' }), /409 reply_failed\): el número lo contesta otro agente/],
  ['409 sin cuerpo', () => new Response('', { status: 409 }), /409 reply_failed/],
  ['409 con HTML', () => new Response('<h1>Conflict</h1>', { status: 409 }), /409/],
  ['404', () => json(404, { error: 'not_found' }), /404 not_found/],
  ['500', () => json(500, {}), /500/],
  ['403', () => json(403, { error: 'insufficient_scope' }), /403 insufficient_scope/],
  ['401 dos veces', () => json(401, {}), /401/],
];

for (const [name, handler, expected] of replyCases) {
  test(`reply con ${name}: error legible, sin secretos y a lo más un reintento (sólo en 401)`, async () => {
    const warnings = [];
    const { notify, fetchImpl } = board(handler, { log: { warn: (m) => warnings.push(m) } });
    await assert.rejects(notify({ ghostyRef: PHONE_REF, aviso }), (error) => {
      assert.match(error.message, expected);
      assert.ok(!error.message.includes(ACCESS_SECRET) && !error.message.includes(REFRESH_SECRET), error.message);
      return true;
    });
    const replies = fetchImpl.calls.filter((c) => c.url.includes('/reply')).length;
    assert.equal(replies, name.startsWith('401') ? 2 : 1);
    assert.ok(!warnings.join('\n').includes(ACCESS_SECRET));
  });
}

test('409 con error o message como objeto: no se registra «[object Object]»', { todo: 'pendiente nuevo sugerido: formato del 409 sin confirmar con Ghosty' }, async () => {
  const { notify } = board(() => json(409, { error: { code: 'reply_failed' }, message: { es: 'no hay conversación' } }));
  await assert.rejects(notify({ ghostyRef: 'x', aviso }), (error) => !error.message.includes('[object Object]'));
});

test('reply con la red caída: rechaza con error (no tumba el proceso)', async () => {
  const { notify } = board(() => { throw new TypeError('fetch failed'); });
  await assert.rejects(notify({ ghostyRef: 'x', aviso }), /fetch failed/);
});

// ---------- 5. selección por env y persistencia ----------

test('modos distintos de «board-reply» siguen en partner/turns (nunca tocan /reply ni la base)', async () => {
  for (const mode of [undefined, '', 'partner', 'BOARD-REPLY', 'board_reply']) {
    const fetchImpl = fakeFetch([['/partner/turns', () => json(200, {})], ['/reply', () => assert.fail('no board')]]);
    const notify = notifierFromEnv({ env: { GHOSTY_NOTIFY_MODE: mode }, db: () => assert.fail('no db'), fetchImpl, log: silent });
    // ghostyNotifier lee la llave de partner de process.env: puede rechazar antes de llamar; basta con que no sea board-reply.
    await Promise.resolve(notify({ ghostyRef: '1', text: 'a', aviso })).catch(() => {});
    assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/reply') || c.url.includes('/oauth2')).length, 0);
  }
});

test('GHOSTY_API_URL con / al final arma URLs sin doble barra', async () => {
  const db = new PeyDb(':memory:');
  const fetchImpl = fakeFetch([rotatingToken(), ['/reply', () => json(200, {})]]);
  const env = { GHOSTY_NOTIFY_MODE: 'board-reply', GHOSTY_API_URL: 'https://g.example/', GHOSTY_AGENT_ID: 'ag', GHOSTY_OAUTH_CLIENT_ID: 'cid', GHOSTY_OAUTH_REFRESH_TOKEN: 'r0' };
  await notifierFromEnv({ env, db: () => db, fetchImpl, log: silent })({ ghostyRef: '1', aviso });
  db.close();
  assert.deepEqual(fetchImpl.calls.map((c) => c.href), ['https://g.example/oauth2/token', 'https://g.example/api/v2/agents/ag/board/conversations/1/reply']);
});

test('rotación persistida en ghosty_oauth: la base manda sobre la variable y sobrevive a un reinicio; nada en logs', async () => {
  const db = new PeyDb(':memory:');
  const logs = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => logs.push(a.join(' '));
  try {
    const fetchImpl = fakeFetch([rotatingToken(), ['/reply', () => json(200, {})]]);
    const env = { GHOSTY_NOTIFY_MODE: 'board-reply', GHOSTY_AGENT_ID: 'ag', GHOSTY_OAUTH_CLIENT_ID: 'cid', GHOSTY_OAUTH_REFRESH_TOKEN: REFRESH_SECRET };
    await notifierFromEnv({ env, db: () => db, fetchImpl })({ ghostyRef: '1', aviso });
    assert.equal(db.ghostyRefreshToken(), 'rt-1');
    await notifierFromEnv({ env, db: () => db, fetchImpl })({ ghostyRef: '1', aviso });
    assert.deepEqual(usedRefreshTokens(fetchImpl), [REFRESH_SECRET, 'rt-1']);
    assert.equal(db.ghostyRefreshToken(), 'rt-2');
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM ghosty_oauth').get().n, 1);
  } finally {
    Object.assign(console, orig);
    db.close();
  }
  assert.ok(!/rt-\d|SECRETO/.test(logs.join('\n')), logs.join('\n'));
});

test('refresh token con comillas, SQL y 10 000 caracteres se guarda y se lee tal cual', () => {
  const db = new PeyDb(':memory:');
  for (const token of ["a'b\"c; DROP TABLE ghosty_oauth;--", 'ñ😀', 'x'.repeat(10_000)]) {
    db.saveGhostyRefreshToken(token);
    assert.equal(db.ghostyRefreshToken(), token);
  }
  db.close();
});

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

test('flujo completo board-reply (pago y pieza lista): Bearer, sólo { directive } con folio, pieza y liga; sin iniciales, teléfono ni ref', async () => {
  const fetchImpl = fakeFetch([rotatingToken(), ['/reply', async () => { await new Promise((r) => setTimeout(r, 300)); return json(200, {}); }]]);
  const env = { GHOSTY_NOTIFY_MODE: 'board-reply', GHOSTY_AGENT_ID: 'ag', GHOSTY_OAUTH_CLIENT_ID: 'cid', GHOSTY_OAUTH_REFRESH_TOKEN: REFRESH_SECRET };
  let notify;
  const t = await setupServer({ notify: (m) => notify(m) });
  notify = notifierFromEnv({ env, db: () => t.db, fetchImpl, log: silent });
  try {
    const order = await t.newOrder();
    const t0 = Date.now();
    assert.equal((await t.webhook(order)).status, 200);
    assert.ok(Date.now() - t0 < 250, 'el webhook esperó al reply');
    const { numRef } = await (await t.post('/api/agent/jobs/next', {}, AGENT)).json();
    await t.post(`/api/agent/jobs/${numRef}/estado`, { estado: 'imprimiendo' }, AGENT);
    const foto = await fetch(`${t.base}/api/agent/jobs/${numRef}/media/foto`, {
      method: 'PUT', headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${AGENT}` }, body: Buffer.from([0xff, 0xd8, 0xff]),
    });
    assert.ok(foto.status < 300, `foto ${foto.status}`);
    assert.equal((await t.post(`/api/agent/jobs/${numRef}/estado`, { estado: 'terminado' }, AGENT)).status, 200);
    await new Promise((r) => setTimeout(r, 800));
    const replies = fetchImpl.calls.filter((c) => c.url.includes('/reply'));
    assert.equal(replies.length, 2);
    for (const reply of replies) {
      assert.equal(reply.href, 'https://www.ghosty.studio/api/v2/agents/ag/board/conversations/wa%3A5215550001111/reply');
      assert.equal(reply.init.headers.Authorization, `Bearer ${ACCESS_SECRET}-1`);
      const body = JSON.parse(reply.init.body);
      assert.deepEqual(Object.keys(body), ['directive']);
      assert.ok(body.directive.length <= 1000);
      assert.ok(body.directive.includes(numRef) && body.directive.includes('llavero'), body.directive);
      for (const leak of [INICIALES, '5215550001111', PHONE_REF, order.orderId]) assert.ok(!body.directive.includes(leak), `${leak} en: ${body.directive}`);
    }
    assert.match(JSON.parse(replies[1].init.body).directive, /https:\/\/t\.example\/api\/print\/media\/\S+\/foto/);
    assert.equal(t.db.ghostyRefreshToken(), 'rt-1');
    assert.ok(!/SECRETO|rt-1/.test(t.logs.join('\n')), t.logs.join('\n'));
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
