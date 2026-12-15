import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { createApi } from '../print-agent/src/api.mjs';
import { liveRouter } from '../server/print-live.mjs';

const quiet = { log() {}, warn() {}, error() {} };
const jpeg = Buffer.from([0xff, 0xd8, 0x11, 0x22, 0xff, 0xd9]);

async function setup({ ownerKey = 'llave-dueno', ...options } = {}) {
  const app = express();
  const live = liveRouter({ agentTokens: [{ name: 'p2s', token: 'tok-agente' }], ownerKey, log: quiet, ...options });
  app.use(live);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = (path, { method = 'GET', key = ownerKey, json } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
    body: json ? JSON.stringify(json) : undefined,
  });
  const api = createApi({ baseUrl: base, token: 'tok-agente' });
  return { base, api, owner, live, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('en vivo: la página pública no pide llave y fuera de aire no guarda cuadro', async () => {
  const t = await setup();
  try {
    const page = await fetch(`${t.base}/en-vivo`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /Fuera de aire/);
    assert.match(html, /Llaveros, placas y portatarjetas/);
    assert.match(html, /\$20/);
    assert.match(html, /removeAttribute\('src'\)/);
    assert.match(html, /\[hidden\]\s*\{\s*display:\s*none !important/);
    assert.equal(html.includes('<video'), false);
    assert.equal(html.includes('<button'), false);
    assert.equal(html.includes('llave-dueno'), false);
    assert.equal(html.includes('/en-vivo/control'), false);
    assert.equal(html.includes('folio'), false);
    assert.equal(html.includes('teléfono'), false);
    assert.equal(html.includes('iniciales'), false);
    assert.equal(html.includes('cola'), false);
    assert.equal(html.includes('cama'), false);
    for (const word of ['paus', 'velocidad', 'imprim']) {
      assert.equal(html.toLowerCase().includes(word), false, word);
    }
    assert.deepEqual(await (await fetch(`${t.base}/api/en-vivo`)).json(), { live: false });
    assert.equal((await fetch(`${t.base}/api/en-vivo/stream`)).status, 404);
  } finally {
    await t.close();
  }
});

test('en vivo: el público no enciende, no corta y no manda cuadros', async () => {
  const t = await setup();
  try {
    for (const path of ['/api/en-vivo/control', '/api/agent/en-vivo']) {
      assert.equal((await fetch(`${t.base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ on: true }),
      })).status, 401);
    }
    assert.equal((await fetch(`${t.base}/api/agent/en-vivo/frame`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', Authorization: 'Bearer llave-dueno' },
      body: jpeg,
    })).status, 401);
    assert.deepEqual(await t.api.liveWanted(), { on: false });
  } finally {
    await t.close();
  }
});

test('en vivo: la llave de la cama enciende y el agente empuja el MJPEG; corte borra el cuadro', async () => {
  const t = await setup();
  try {
    assert.equal((await t.owner('/api/en-vivo/control', { method: 'POST', key: 'tok-agente', json: { on: true } })).status, 401);
    assert.equal((await t.owner('/api/en-vivo/control', { method: 'POST', json: { on: true } })).status, 200);
    assert.deepEqual(await t.api.liveWanted(), { on: true });
    await t.api.liveFrame(jpeg);
    assert.deepEqual(await (await fetch(`${t.base}/api/en-vivo`)).json(), { live: true });
    const shot = await fetch(`${t.base}/api/en-vivo/frame`);
    assert.equal(shot.headers.get('content-type'), 'image/jpeg');
    assert.ok(Buffer.from(await shot.arrayBuffer()).equals(jpeg));
    const stream = await fetch(`${t.base}/api/en-vivo/stream`);
    assert.match(stream.headers.get('content-type'), /multipart\/x-mixed-replace/);
    const reader = stream.body.getReader();
    let received = Buffer.alloc(0);
    while (!received.includes(jpeg)) {
      const { value, done } = await reader.read();
      if (done) break;
      received = Buffer.concat([received, Buffer.from(value)]);
    }
    assert.ok(received.includes(jpeg));
    await reader.cancel();
    assert.deepEqual(await t.api.liveSet(false), { on: false });
    const gone = await fetch(`${t.base}/api/en-vivo/stream`);
    assert.equal(gone.status, 404);
    assert.equal((await fetch(`${t.base}/api/en-vivo/frame`)).status, 404);
    assert.equal(Buffer.from(await gone.arrayBuffer()).includes(jpeg), false);
    assert.deepEqual(await (await fetch(`${t.base}/api/en-vivo`)).json(), { live: false });
  } finally {
    await t.close();
  }
});

test('en vivo: si el agente deja de empujar, la sesión se apaga sola', async () => {
  let clock = 0;
  const t = await setup({ now: () => clock, staleMs: 8_000 });
  try {
    await t.api.liveSet(true);
    await t.api.liveFrame(jpeg);
    clock = 7_999;
    assert.deepEqual(await (await fetch(`${t.base}/api/en-vivo`)).json(), { live: true });
    clock = 8_000;
    assert.deepEqual(await (await fetch(`${t.base}/api/en-vivo`)).json(), { live: false });
    assert.deepEqual(await t.api.liveWanted(), { on: false });
    assert.equal((await fetch(`${t.base}/api/en-vivo/stream`)).status, 404);
    await assert.rejects(t.api.liveFrame(jpeg), /409/);
  } finally {
    await t.close();
  }
});

function jpegOf(size) {
  const body = Buffer.alloc(size, 0x11);
  body[0] = 0xff;
  body[1] = 0xd8;
  body[size - 2] = 0xff;
  body[size - 1] = 0xd9;
  return body;
}

function idleStream(port) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.on('error', (error) => {
      if (!settled) reject(error);
    });
    socket.once('connect', () => {
      settled = true;
      socket.write('GET /api/en-vivo/stream HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
      socket.pause();
      resolve(socket);
    });
  });
}

async function waitFor(predicate) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('tiempo de espera');
}

test('en vivo: un socket que no lee no acumula los cuadros siguientes', async () => {
  const t = await setup();
  const heavy = jpegOf(100 * 1024);
  const sockets = [];
  try {
    await t.api.liveSet(true);
    await t.api.liveFrame(jpeg);
    const port = Number(new URL(t.base).port);
    sockets.push(await idleStream(port));
    await waitFor(() => t.live.viewerCount() === 1);
    for (let i = 0; i < 8; i += 1) assert.deepEqual(await t.api.liveFrame(heavy), { ok: true });
    assert.equal(t.live.viewerCount(), 1);
    assert.ok(t.live.bufferedBytes() < heavy.length * 2, `buffered ${t.live.bufferedBytes()}`);
    const stream = await fetch(`${t.base}/api/en-vivo/stream`);
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    let received = Buffer.alloc(0);
    while (received.length < heavy.length) {
      const { value, done } = await reader.read();
      if (done) break;
      received = Buffer.concat([received, Buffer.from(value)]);
    }
    const mark = jpegOf(32);
    await t.api.liveFrame(mark);
    while (!received.includes(mark)) {
      const { value, done } = await reader.read();
      if (done) break;
      received = Buffer.concat([received, Buffer.from(value)]);
    }
    assert.ok(received.includes(mark));
    await reader.cancel();
  } finally {
    for (const socket of sockets) socket.destroy();
    await t.close();
  }
});

test('en vivo: un espectador con más de 1 MB en buffer se cierra', async () => {
  const t = await setup();
  const huge = jpegOf(1_200_000);
  let slow;
  try {
    await t.api.liveSet(true);
    await t.api.liveFrame(jpeg);
    slow = await idleStream(Number(new URL(t.base).port));
    await waitFor(() => t.live.viewerCount() === 1);
    const closed = new Promise((resolve) => slow.once('close', resolve));
    await t.api.liveFrame(huge);
    assert.equal(t.live.viewerCount(), 0);
    assert.equal(t.live.bufferedBytes(), 0);
    await t.api.liveFrame(huge);
    assert.equal(t.live.bufferedBytes(), 0);
    slow.resume();
    await closed;
  } finally {
    slow?.destroy();
    await t.close();
  }
});

test('en vivo: el espectador 51 recibe 503', async () => {
  const t = await setup();
  const sockets = [];
  try {
    await t.api.liveSet(true);
    await t.api.liveFrame(jpeg);
    const port = Number(new URL(t.base).port);
    for (let i = 0; i < 50; i += 1) sockets.push(await idleStream(port));
    await waitFor(() => t.live.viewerCount() === 50);
    const extra = await fetch(`${t.base}/api/en-vivo/stream`);
    assert.equal(extra.status, 503);
    assert.equal((await extra.json()).error, 'demasiados espectadores');
    assert.equal(t.live.viewerCount(), 50);
    sockets[0].destroy();
    await waitFor(() => t.live.viewerCount() === 49);
    const again = await fetch(`${t.base}/api/en-vivo/stream`);
    assert.equal(again.status, 200);
    await again.body.cancel();
  } finally {
    for (const socket of sockets) socket.destroy();
    await t.close();
  }
});

test('en vivo: sin PRINT_OWNER_KEY el control queda apagado y la página pública sigue', async () => {
  const t = await setup({ ownerKey: '' });
  try {
    assert.equal((await t.owner('/api/en-vivo/control')).status, 503);
    assert.equal((await fetch(`${t.base}/en-vivo`)).status, 200);
    assert.deepEqual(await t.api.liveSet(true), { on: true });
  } finally {
    await t.close();
  }
});
