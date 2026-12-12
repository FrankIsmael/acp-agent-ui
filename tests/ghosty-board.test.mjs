import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PeyDb } from '../server/pey-db.mjs';
import { boardReplyNotifier, directiveFor, ghostyOAuth, MAX_DIRECTIVE, notifierFromEnv } from '../server/ghosty-board.mjs';

const BASE = 'https://ghosty.test';
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// fetch simulado: /oauth2/token rota el refresh token; el reply responde lo que diga `replies` en orden.
function fakeGhosty({ replies = [200], tokenStatus = 200 } = {}) {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/oauth2/token')) {
      if (tokenStatus !== 200) return json(tokenStatus, { error: 'invalid_grant' });
      n += 1;
      return json(200, { access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: 'Bearer', expires_in: 3600 });
    }
    const status = replies.shift() ?? 200;
    if (status === 409) return json(409, { error: 'reply_failed', message: 'el número lo contesta otro agente' });
    if (status === 401) return json(401, { error: 'unauthorized' });
    return json(status, { replied: true });
  };
  const tokenCalls = () => calls.filter((c) => c.url.endsWith('/oauth2/token'));
  const replyCalls = () => calls.filter((c) => c.url.includes('/reply'));
  return { fetchImpl, calls, tokenCalls, replyCalls };
}

function memoryStore(initial = 'refresh-0') {
  const store = { value: initial, saved: [] };
  store.get = () => store.value;
  store.set = (token) => {
    store.value = token;
    store.saved.push(token);
  };
  return store;
}

const aviso = { tipo: 'pagado', folio: '1234567', pieza: 'llavero' };

test('éxito: POST al reply del agente con {directive}, Bearer y ref codificado en la URL', async () => {
  const g = fakeGhosty();
  const store = memoryStore();
  const auth = ghostyOAuth({ clientId: 'cli', baseUrl: BASE, store, fetchImpl: g.fetchImpl });
  const notify = boardReplyNotifier({ agentId: 'ag_1', auth, baseUrl: BASE, fetchImpl: g.fetchImpl, log: { warn() {} } });
  await notify({ ghostyRef: '+52 1 555/000', text: 'ignorado', aviso });
  const [reply] = g.replyCalls();
  assert.equal(reply.url, `${BASE}/api/v2/agents/ag_1/board/conversations/%2B52%201%20555%2F000/reply`);
  assert.equal(reply.init.method, 'POST');
  assert.equal(reply.init.headers.Authorization, 'Bearer access-1');
  assert.deepEqual(Object.keys(JSON.parse(reply.init.body)), ['directive']);
  assert.match(JSON.parse(reply.init.body).directive, /folio 1234567/);
  // El refresh se pidió con grant_type=refresh_token y el client_id.
  const form = new URLSearchParams(g.tokenCalls()[0].init.body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), 'refresh-0');
  assert.equal(form.get('client_id'), 'cli');
  // Segundo aviso: el access token sigue en memoria, no se refresca otra vez.
  await notify({ ghostyRef: 'card_9', aviso });
  assert.equal(g.tokenCalls().length, 1);
  assert.equal(g.replyCalls()[1].init.headers.Authorization, 'Bearer access-1');
});

test('el access token caduca: se refresca al pasar su expires_in', async () => {
  const g = fakeGhosty();
  let t = 0;
  const auth = ghostyOAuth({ clientId: 'cli', baseUrl: BASE, store: memoryStore(), fetchImpl: g.fetchImpl, now: () => t });
  assert.equal(await auth.accessToken(), 'access-1');
  t = 3_000_000;
  assert.equal(await auth.accessToken(), 'access-1');
  t = 3_600_000;
  assert.equal(await auth.accessToken(), 'access-2');
});

test('401 → refresca y reintenta una sola vez', async () => {
  const g = fakeGhosty({ replies: [401, 200] });
  const store = memoryStore();
  const auth = ghostyOAuth({ clientId: 'cli', baseUrl: BASE, store, fetchImpl: g.fetchImpl });
  const notify = boardReplyNotifier({ agentId: 'ag_1', auth, baseUrl: BASE, fetchImpl: g.fetchImpl });
  await notify({ ghostyRef: '5215550001111', aviso });
  assert.deepEqual(g.replyCalls().map((c) => c.init.headers.Authorization), ['Bearer access-1', 'Bearer access-2']);
  assert.equal(g.tokenCalls().length, 2);
  // Dos 401 seguidos: no hay tercer intento.
  const g2 = fakeGhosty({ replies: [401, 401, 200] });
  const auth2 = ghostyOAuth({ clientId: 'cli', baseUrl: BASE, store: memoryStore(), fetchImpl: g2.fetchImpl });
  const notify2 = boardReplyNotifier({ agentId: 'ag_1', auth: auth2, baseUrl: BASE, fetchImpl: g2.fetchImpl });
  await assert.rejects(notify2({ ghostyRef: 'x', aviso }), /401/);
  assert.equal(g2.replyCalls().length, 2);
});

test('409 reply_failed: error con causa legible y queda en el log', async () => {
  const g = fakeGhosty({ replies: [409] });
  const logs = [];
  const auth = ghostyOAuth({ clientId: 'cli', baseUrl: BASE, store: memoryStore(), fetchImpl: g.fetchImpl });
  const notify = boardReplyNotifier({ agentId: 'ag_1', auth, baseUrl: BASE, fetchImpl: g.fetchImpl, log: { warn: (m) => logs.push(m) } });
  await assert.rejects(notify({ ghostyRef: 'x', aviso }), /409 reply_failed\): el número lo contesta otro agente/);
  assert.equal(g.replyCalls().length, 1);
  assert.ok(logs.some((m) => m.includes('folio 1234567') && m.includes('el número lo contesta otro agente')));
});

test('rotación: el refresh token nuevo se persiste en la base y el siguiente refresco lo usa', async () => {
  const db = new PeyDb(':memory:');
  try {
    const g = fakeGhosty({ replies: [200, 401, 200] });
    const env = { GHOSTY_NOTIFY_MODE: 'board-reply', GHOSTY_AGENT_ID: 'ag_1', GHOSTY_OAUTH_CLIENT_ID: 'cli', GHOSTY_OAUTH_REFRESH_TOKEN: 'refresh-0', GHOSTY_API_URL: BASE };
    const logs = [];
    const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
    const notify = notifierFromEnv({ env, db: () => db, fetchImpl: g.fetchImpl, log });
    await notify({ ghostyRef: 'x', aviso });
    assert.equal(db.ghostyRefreshToken(), 'refresh-1');
    // Tras un 401 se refresca con el guardado en la base (no con el de env, ya rotado).
    await notify({ ghostyRef: 'x', aviso });
    assert.equal(new URLSearchParams(g.tokenCalls()[1].init.body).get('refresh_token'), 'refresh-1');
    assert.equal(db.ghostyRefreshToken(), 'refresh-2');
    // Un proceso nuevo (memoria vacía) arranca con el de la base aunque env siga con el viejo.
    const g2 = fakeGhosty();
    await notifierFromEnv({ env, db: () => db, fetchImpl: g2.fetchImpl, log })({ ghostyRef: 'x', aviso });
    assert.equal(new URLSearchParams(g2.tokenCalls()[0].init.body).get('refresh_token'), 'refresh-2');
    // Ningún token llega al log.
    assert.ok(!logs.some((m) => /refresh-|access-/.test(m)));
  } finally {
    db.close();
  }
});

test('refresh rechazado (invalid_grant): error sin el token y sin llamar al reply', async () => {
  const g = fakeGhosty({ tokenStatus: 400 });
  const auth = ghostyOAuth({ clientId: 'cli', baseUrl: BASE, store: memoryStore('secreto-viejo'), fetchImpl: g.fetchImpl });
  const notify = boardReplyNotifier({ agentId: 'ag_1', auth, baseUrl: BASE, fetchImpl: g.fetchImpl });
  const error = await notify({ ghostyRef: 'x', aviso }).catch((e) => e);
  assert.match(error.message, /400 invalid_grant/);
  assert.ok(!error.message.includes('secreto-viejo'));
  assert.equal(g.replyCalls().length, 0);
});

test('dos avisos a la vez con el token caducado: un solo refresco (no se reusa un refresh rotado)', async () => {
  const g = fakeGhosty();
  const auth = ghostyOAuth({ clientId: 'cli', baseUrl: BASE, store: memoryStore(), fetchImpl: g.fetchImpl });
  const tokens = await Promise.all([auth.accessToken(), auth.accessToken()]);
  assert.deepEqual(tokens, ['access-1', 'access-1']);
  assert.equal(g.tokenCalls().length, 1);
});

test('selección por env: sin GHOSTY_NOTIFY_MODE sigue el turno de partner', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => (calls.push({ url: String(url), init }), new Response('{}', { status: 200 }));
  const keys = ['GHOSTY_NOTIFY_URL', 'GHOSTY_PARTNER_KEY', 'GHOSTY_PARTNER_KEY_SECRET', 'GHOSTY_PREVIEW_TOKEN'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.GHOSTY_PARTNER_KEY = 'gk_1';
  process.env.GHOSTY_PARTNER_KEY_SECRET = 's';
  delete process.env.GHOSTY_NOTIFY_URL;
  try {
    await notifierFromEnv({ env: {}, db: () => null, fetchImpl })({ ghostyRef: 'wa:1', text: 'hola', aviso });
    assert.equal(calls[0].url, 'https://www.ghosty.studio/api/v2/partner/turns');
    assert.deepEqual(JSON.parse(calls[0].init.body), { externalId: process.env.GHOSTY_TENANT_ID || 'pey', groupId: 'wa:1', text: 'hola' });
  } finally {
    for (const k of keys) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  }
});

test('directive: sólo folio, pieza y liga de seguimiento, nunca iniciales; máx. 1000 caracteres', () => {
  const pagado = directiveFor({ tipo: 'pagado', folio: '7654321', pieza: 'placa', iniciales: 'XYZ', ghostyRef: '5215550001111' });
  assert.match(pagado, /folio 7654321/);
  assert.match(pagado, /placa/);
  assert.ok(!pagado.includes('XYZ') && !pagado.includes('5215550001111'));
  const listo = directiveFor({ tipo: 'terminado', folio: '1', pieza: 'llavero', ligas: ['https://t.example/api/print/media/abc/foto', 'javascript:x'] });
  assert.match(listo, /https:\/\/t\.example\/api\/print\/media\/abc\/foto/);
  assert.ok(!listo.includes('javascript:'));
  const largo = directiveFor({ tipo: 'terminado', folio: '1', pieza: 'llavero', ligas: [`https://t.example/${'a'.repeat(2000)}`] });
  assert.equal(largo.length, MAX_DIRECTIVE);
  assert.match(directiveFor({ tipo: 'error', folio: '2', pieza: 'placa' }), /no pudimos imprimir/);
});
