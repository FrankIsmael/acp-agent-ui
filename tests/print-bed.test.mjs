import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { createApi } from '../print-agent/src/api.mjs';
import { firstConfirmation, remoteBed } from '../print-agent/src/bed.mjs';
import { bedRouter } from '../server/print-bed.mjs';

const quiet = { log() {}, warn() {}, error() {} };

async function setup({ ownerKey = 'llave-dueno', ...options } = {}) {
  const app = express();
  app.use(bedRouter({ agentTokens: [{ name: 'p2s', token: 'tok-agente' }], ownerKey, log: quiet, ...options }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = (path, { method = 'GET', key = ownerKey } = {}) => fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${key}` } });
  const api = createApi({ baseUrl: base, token: 'tok-agente' });
  return { base, api, owner, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('cama: el agente espera hasta que el dueño confirma desde la página', async () => {
  const t = await setup();
  try {
    let polls = 0;
    await remoteBed({
      api: t.api,
      printer: { photo: async () => Buffer.from('jpg') },
      log: quiet,
      sleep: async () => {
        assert.ok(++polls < 3, 'no se enteró de la confirmación');
        const { pendientes } = await (await t.owner('/api/cama')).json();
        assert.equal(pendientes.length, 1);
        const { ronda } = pendientes[0];
        assert.equal(await (await t.owner(`/api/cama/${ronda}/foto`)).text(), 'jpg');
        // GET no confirma (vista previa de ligas).
        assert.equal((await t.owner(`/api/cama/${ronda}/libre`)).status, 404);
        assert.equal((await t.owner(`/api/cama/${ronda}/libre`, { method: 'POST' })).status, 200);
      },
    });
    assert.equal(polls, 1);
  } finally {
    await t.close();
  }
});

test('cama: sin la llave del dueño no se ve ni se confirma; el token del agente no sirve', async () => {
  const t = await setup();
  try {
    const ronda = '00000000-0000-4000-8000-000000000000';
    await t.api.bed(ronda);
    for (const key of ['otra', 'tok-agente']) {
      assert.equal((await t.owner('/api/cama', { key })).status, 401);
      assert.equal((await t.owner(`/api/cama/${ronda}/libre`, { method: 'POST', key })).status, 401);
    }
    assert.deepEqual(await t.api.bed(ronda), { libre: false });
  } finally {
    await t.close();
  }
});

test('cama: una confirmación vieja no sirve para la siguiente ronda', async () => {
  const t = await setup();
  try {
    const primera = '00000000-0000-4000-8000-000000000001';
    const segunda = '00000000-0000-4000-8000-000000000002';
    await t.api.bed(primera);
    await t.owner(`/api/cama/${primera}/libre`, { method: 'POST' });
    assert.deepEqual(await t.api.bed(primera), { libre: true });
    assert.deepEqual(await t.api.bed(segunda), { libre: false });
    assert.equal((await t.owner(`/api/cama/${primera}/libre`, { method: 'POST' })).status, 404);
  } finally {
    await t.close();
  }
});

test('cama: sin PRINT_OWNER_KEY la confirmación remota queda apagada', async () => {
  const t = await setup({ ownerKey: '' });
  try {
    await assert.rejects(t.api.bed('00000000-0000-4000-8000-000000000000'), /503/);
  } finally {
    await t.close();
  }
});

test('cama: la primera confirmación cancela la otra espera', async () => {
  let cancelada = false;
  await firstConfirmation([
    async () => {},
    (signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => ((cancelada = true), reject(signal.reason)))),
  ]);
  assert.equal(cancelada, true);
});

test('cama: cada ronda nueva avisa una vez al dueño, con una liga que sólo sirve para esa ronda', async () => {
  const { hookBody } = await import('../server/ghosty-hook.mjs');
  const avisos = [];
  const t = await setup({ notify: async (aviso) => avisos.push(aviso), ownerRef: 'wa:5215550000000', publicUrl: 'https://t.example/' });
  try {
    const primera = '00000000-0000-4000-8000-000000000001';
    await t.api.bed(primera);
    await t.api.bed(primera);
    assert.equal(avisos.length, 1);
    const body = hookBody(avisos[0]);
    assert.equal(body.ghostyRef, 'wa:5215550000000');
    assert.equal(body.status, 'cama');
    assert.equal(body.numRef, 'cama-00000000');
    assert.ok(body.confirmUrl.startsWith('https://t.example/cama#t='));
    assert.ok(!body.confirmUrl.includes('llave-dueno'));
    const key = body.confirmUrl.split('#t=')[1];
    assert.equal((await t.owner(`/api/cama/${primera}/libre`, { method: 'POST', key })).status, 200);
    await t.api.bed('00000000-0000-4000-8000-000000000002');
    assert.equal((await t.owner('/api/cama', { key })).status, 401);
    assert.equal(avisos.length, 2);
  } finally {
    await t.close();
  }
});

test('cama: si el WhatsApp falla, el aviso se reintenta en los sondeos (sin inundar) hasta que sale', async () => {
  const intentos = [];
  let t = 0;
  const notify = async () => {
    intentos.push(t);
    if (intentos.length === 1) throw new Error('whatsapp caído');
  };
  const s = await setup({ notify, ownerRef: 'wa:5215550000000', publicUrl: 'https://t.example/', now: () => t });
  try {
    const ronda = '00000000-0000-4000-8000-000000000003';
    await s.api.bed(ronda); // t=0: falla
    await new Promise((r) => setImmediate(r));
    t = 1_000;
    await s.api.bed(ronda); // dentro de los 60 s: no reintenta todavía
    assert.equal(intentos.length, 1);
    t = 61_000;
    await s.api.bed(ronda); // reintenta y sale
    await new Promise((r) => setImmediate(r));
    t = 62_000;
    await s.api.bed(ronda); // ya avisado: no vuelve a mandar
    assert.deepEqual(intentos, [0, 61_000]);
  } finally {
    await s.close();
  }
});
