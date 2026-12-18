import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hookBody, inboundHookNotifier, notifierFromEnv } from '../server/ghosty-hook.mjs';

const URL_HOOK = 'https://hooks.example/api/hooks/in/ghk_SECRETO';
const quiet = { log() {}, warn() {}, error() {} };
const reply = (status) => new Response(JSON.stringify({ event: { id: 'evt_1' } }), { status, headers: { 'Content-Type': 'application/json' } });
const noWait = { retryDelaysMs: [0, 0] };

// fetch simulado: responde lo que diga `answers` en orden (un Error = fallo de red).
function fakeFetch(answers = [202]) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = answers.shift() ?? 202;
    if (next instanceof Error) throw next;
    return reply(next);
  };
  return { fetchImpl, calls };
}

test('pagado: POST a la liga con {ghostyRef, status:"paid", numRef} e Idempotency-Key «<folio>-paid»', async () => {
  const g = fakeFetch();
  await inboundHookNotifier({ url: URL_HOOK, fetchImpl: g.fetchImpl, log: quiet })({ ghostyRef: 'wa:5215550001111', text: 'ignorado', aviso: { tipo: 'pagado', folio: '4671765', pieza: 'llavero' } });
  assert.equal(g.calls.length, 1);
  assert.equal(g.calls[0].url, URL_HOOK);
  assert.equal(g.calls[0].init.method, 'POST');
  assert.equal(g.calls[0].init.headers['Idempotency-Key'], '4671765-paid');
  assert.deepEqual(JSON.parse(g.calls[0].init.body), { ghostyRef: 'wa:5215550001111', status: 'paid', numRef: '4671765' });
});

test('en_cola: el status que llega a Ghosty es en_cola', () => {
  assert.equal(hookBody({ ghostyRef: 'wa:5215550001111', aviso: { tipo: 'en_cola', folio: '5734013' } }).status, 'en_cola');
});

test('terminado: manda photoUrl y trackingUrl; nunca iniciales ni pieza', () => {
  const body = hookBody({
    ghostyRef: 'card_9',
    aviso: { tipo: 'terminado', folio: '1', pieza: 'placa', fotoUrl: 'https://t.example/f', timelapseUrl: 'https://t.example/t', simulado: true },
  });
  assert.deepEqual(body, { ghostyRef: 'card_9', status: 'terminado', numRef: '1', photoUrl: 'https://t.example/f', trackingUrl: 'https://t.example/t', simulado: true });
  assert.deepEqual(hookBody({ ghostyRef: 'x', aviso: { tipo: 'error', folio: '2' } }), { ghostyRef: 'x', status: 'error', numRef: '2' });
});

test('pedidos de la página (web:…): no se llama a la liga', async () => {
  const g = fakeFetch();
  await inboundHookNotifier({ url: URL_HOOK, fetchImpl: g.fetchImpl, log: quiet })({ ghostyRef: 'web:abc', aviso: { tipo: 'pagado', folio: '1' } });
  assert.equal(g.calls.length, 0);
});

test('fallo de red, 429 y 5xx se reintentan con la MISMA Idempotency-Key; 202 corta', async () => {
  const g = fakeFetch([new TypeError('fetch failed'), 503, 202]);
  await inboundHookNotifier({ url: URL_HOOK, fetchImpl: g.fetchImpl, log: quiet, ...noWait })({ ghostyRef: 'x', aviso: { tipo: 'pagado', folio: '7' } });
  assert.equal(g.calls.length, 3);
  assert.deepEqual([...new Set(g.calls.map((c) => c.init.headers['Idempotency-Key']))], ['7-paid']);
  const g2 = fakeFetch([429, 200]);
  await inboundHookNotifier({ url: URL_HOOK, fetchImpl: g2.fetchImpl, log: quiet, ...noWait })({ ghostyRef: 'x', aviso: { tipo: 'pagado', folio: '7' } });
  assert.equal(g2.calls.length, 2);
});

test('se rinde tras los reintentos y el error no trae la liga', async () => {
  const g = fakeFetch([502, 502, 502, 502]);
  const error = await inboundHookNotifier({ url: URL_HOOK, fetchImpl: g.fetchImpl, log: quiet, ...noWait })({ ghostyRef: 'x', aviso: { tipo: 'pagado', folio: '7' } }).catch((e) => e);
  assert.equal(g.calls.length, 3);
  assert.match(error.message, /502/);
  assert.ok(!error.message.includes('ghk_'));
  const net = fakeFetch([new Error(`fetch failed ${URL_HOOK}`), new Error('x'), new Error('x')]);
  const logs = [];
  const err = await inboundHookNotifier({ url: URL_HOOK, fetchImpl: net.fetchImpl, log: { warn: (m) => logs.push(m) }, ...noWait })({ ghostyRef: 'x', aviso: { tipo: 'pagado', folio: '7' } }).catch((e) => e);
  assert.ok(!err.message.includes('ghk_') && !logs.join('\n').includes('ghk_'));
});

test('4xx (liga mala, aviso apagado) no se reintenta', async () => {
  const g = fakeFetch([404, 202]);
  await assert.rejects(inboundHookNotifier({ url: URL_HOOK, fetchImpl: g.fetchImpl, log: quiet, ...noWait })({ ghostyRef: 'x', aviso: { tipo: 'pagado', folio: '7' } }), /404/);
  assert.equal(g.calls.length, 1);
});

test('sin GHOSTY_INBOUND_HOOK_URL: error claro y sin llamar a nadie; la liga sale del env', async () => {
  const g = fakeFetch();
  await assert.rejects(notifierFromEnv({ env: {}, fetchImpl: g.fetchImpl, log: quiet })({ ghostyRef: 'x', aviso: { tipo: 'pagado', folio: '7' } }), /GHOSTY_INBOUND_HOOK_URL/);
  assert.equal(g.calls.length, 0);
  await notifierFromEnv({ env: { GHOSTY_INBOUND_HOOK_URL: URL_HOOK }, fetchImpl: g.fetchImpl, log: quiet })({ ghostyRef: 'x', aviso: { tipo: 'pagado', folio: '7' } });
  assert.equal(g.calls[0].url, URL_HOOK);
});

test('sin ghostyRef o sin folio: error, no se llama', async () => {
  const g = fakeFetch();
  const notify = inboundHookNotifier({ url: URL_HOOK, fetchImpl: g.fetchImpl, log: quiet });
  await assert.rejects(notify({ ghostyRef: '', aviso: { tipo: 'pagado', folio: '1' } }), /ghostyRef/);
  await assert.rejects(notify({ ghostyRef: 'x', aviso: { tipo: 'pagado' } }), /folio/);
  assert.equal(g.calls.length, 0);
});
