import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PeyDb } from '../server/pey-db.mjs';
import { directiveFor, ghostyBoardNotifier, ghostyOAuth, notifierFromEnv } from '../server/ghosty-board.mjs';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// fetch simulado: responde según la ruta y guarda cada llamada.
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const path = new URL(url).pathname;
    const handler = routes.find(([match]) => path.includes(match))?.[1];
    if (!handler) throw new Error(`ruta no simulada: ${path}`);
    return handler({ url: String(url), init, calls });
  };
  fn.calls = calls;
  return fn;
}

function memStore(initial = {}) {
  const data = { ...initial };
  return { get: (k) => data[k], set: (k, v) => (data[k] = v), data };
}

const tokenRoute = (seq = 1) => [
  '/oauth2/token',
  ({ init }) => {
    const form = new URLSearchParams(init.body);
    const n = seq++;
    return json(200, { access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600, used: form.get('refresh_token') });
  },
];

test('directive: lleva el aviso y no pasa de 1000 caracteres', () => {
  assert.match(directiveFor('Pago confirmado, folio 123'), /«Pago confirmado, folio 123»$/);
  const long = directiveFor('x'.repeat(5000));
  assert.ok(long.length <= 1000);
  assert.ok(long.endsWith('…»'));
});

test('éxito: canjea el refresh token, guarda el rotado y responde en la conversación con directive', async () => {
  const fetchImpl = fakeFetch([tokenRoute(), ['/reply', () => json(200, { ok: true })]]);
  const store = memStore();
  const oauth = ghostyOAuth({ clientId: 'cid', initialRefreshToken: 'rt-0', store, fetchImpl });
  const notify = ghostyBoardNotifier({ agentId: 'ag 1', oauth, fetchImpl });
  await notify({ ghostyRef: 'wa:5212331293536', text: 'Pago confirmado' });

  const [tokenCall, replyCall] = fetchImpl.calls;
  const form = new URLSearchParams(tokenCall.init.body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), 'rt-0');
  assert.equal(form.get('client_id'), 'cid');
  assert.equal(store.data.ghosty_oauth_refresh_token, 'rt-1');
  assert.equal(replyCall.url, 'https://www.ghosty.studio/api/v2/agents/ag%201/board/conversations/wa%3A5212331293536/reply');
  assert.equal(replyCall.init.headers.Authorization, 'Bearer at-1');
  assert.match(JSON.parse(replyCall.init.body).directive, /Pago confirmado/);
});

test('el access token se reutiliza mientras no caduca; el refresh guardado gana al de la variable', async () => {
  const fetchImpl = fakeFetch([tokenRoute(), ['/reply', () => json(200, {})]]);
  const store = memStore({ ghosty_oauth_refresh_token: 'rt-guardado' });
  const oauth = ghostyOAuth({ clientId: 'cid', initialRefreshToken: 'rt-env-viejo', store, fetchImpl });
  const notify = ghostyBoardNotifier({ agentId: 'ag', oauth, fetchImpl });
  await notify({ ghostyRef: '1', text: 'a' });
  await notify({ ghostyRef: '2', text: 'b' });
  const tokenCalls = fetchImpl.calls.filter((c) => c.url.includes('/oauth2/token'));
  assert.equal(tokenCalls.length, 1);
  assert.equal(new URLSearchParams(tokenCalls[0].init.body).get('refresh_token'), 'rt-guardado');
});

test('dos avisos a la vez hacen un solo canje (el refresh token rota)', async () => {
  const fetchImpl = fakeFetch([tokenRoute(), ['/reply', () => json(200, {})]]);
  const oauth = ghostyOAuth({ clientId: 'cid', initialRefreshToken: 'rt-0', store: memStore(), fetchImpl });
  const notify = ghostyBoardNotifier({ agentId: 'ag', oauth, fetchImpl });
  await Promise.all([notify({ ghostyRef: '1', text: 'a' }), notify({ ghostyRef: '2', text: 'b' })]);
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/oauth2/token')).length, 1);
});

test('401: renueva el token y reintenta una sola vez', async () => {
  let replies = 0;
  const fetchImpl = fakeFetch([tokenRoute(), ['/reply', () => (++replies === 1 ? json(401, { error: 'invalid_token' }) : json(200, {}))]]);
  const store = memStore();
  const oauth = ghostyOAuth({ clientId: 'cid', initialRefreshToken: 'rt-0', store, fetchImpl });
  await ghostyBoardNotifier({ agentId: 'ag', oauth, fetchImpl })({ ghostyRef: '1', text: 'a' });
  const replyCalls = fetchImpl.calls.filter((c) => c.url.includes('/reply'));
  assert.equal(replyCalls.length, 2);
  assert.equal(replyCalls[1].init.headers.Authorization, 'Bearer at-2');
  assert.equal(store.data.ghosty_oauth_refresh_token, 'rt-2');
});

test('401 dos veces: falla sin un tercer intento', async () => {
  const fetchImpl = fakeFetch([tokenRoute(), ['/reply', () => json(401, {})]]);
  const oauth = ghostyOAuth({ clientId: 'cid', initialRefreshToken: 'rt-0', store: memStore(), fetchImpl });
  await assert.rejects(ghostyBoardNotifier({ agentId: 'ag', oauth, fetchImpl })({ ghostyRef: '1', text: 'a' }), /Ghosty respondió 401/);
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/reply')).length, 2);
});

test('409 reply_failed: error legible', async () => {
  const fetchImpl = fakeFetch([tokenRoute(), ['/reply', () => json(409, { error: 'reply_failed' })]]);
  const oauth = ghostyOAuth({ clientId: 'cid', initialRefreshToken: 'rt-0', store: memStore(), fetchImpl });
  await assert.rejects(
    ghostyBoardNotifier({ agentId: 'ag', oauth, fetchImpl })({ ghostyRef: 'wa:52', text: 'a' }),
    /no pudo retomar la conversación wa:52 \(409 reply_failed\)/,
  );
});

test('canje rechazado: no guarda nada y el error no trae el token', async () => {
  const fetchImpl = fakeFetch([['/oauth2/token', () => json(400, { error: 'invalid_grant' })]]);
  const store = memStore();
  const oauth = ghostyOAuth({ clientId: 'cid', initialRefreshToken: 'rt-secreto', store, fetchImpl });
  await assert.rejects(oauth.accessToken(), (error) => /400 invalid_grant/.test(error.message) && !error.message.includes('rt-secreto'));
  assert.deepEqual(store.data, {});
});

test('rotación persistida en la base: sobrevive a un nuevo notificador (reinicio)', async () => {
  const db = new PeyDb(':memory:');
  const store = { get: (k) => db.getSetting(k), set: (k, v) => db.setSetting(k, v) };
  const fetchImpl = fakeFetch([tokenRoute(), ['/reply', () => json(200, {})]]);
  const env = { GHOSTY_NOTIFY_MODE: 'board-reply', GHOSTY_AGENT_ID: 'ag', GHOSTY_OAUTH_CLIENT_ID: 'cid', GHOSTY_OAUTH_REFRESH_TOKEN: 'rt-0' };
  await notifierFromEnv({ env, store, fetchImpl, partnerNotifier: () => assert.fail('no partner') })({ ghostyRef: '1', text: 'a' });
  assert.equal(db.getSetting('ghosty_oauth_refresh_token'), 'rt-1');
  await notifierFromEnv({ env, store, fetchImpl, partnerNotifier: () => assert.fail('no partner') })({ ghostyRef: '1', text: 'a' });
  const used = fetchImpl.calls.filter((c) => c.url.includes('/oauth2/token')).map((c) => new URLSearchParams(c.init.body).get('refresh_token'));
  assert.deepEqual(used, ['rt-0', 'rt-1']);
  db.close();
});

test('sin GHOSTY_NOTIFY_MODE sigue el turno de partner', () => {
  const partner = async () => {};
  assert.equal(notifierFromEnv({ env: {}, store: memStore(), partnerNotifier: () => partner }), partner);
});

test('faltan variables: error claro, sin llamar a Ghosty', async () => {
  const fetchImpl = fakeFetch([]);
  const notify = notifierFromEnv({ env: { GHOSTY_NOTIFY_MODE: 'board-reply' }, store: memStore(), fetchImpl, partnerNotifier: () => null });
  await assert.rejects(notify({ ghostyRef: '1', text: 'a' }), /GHOSTY_AGENT_ID/);
  assert.equal(fetchImpl.calls.length, 0);
});
