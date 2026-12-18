import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { pedirCotizacion, urlCotizador } from '../../server/cotizador.mjs';
import { crearServidor } from '../bin/servidor-cotizar.mjs';

async function levantar(t, opts) {
  const server = crearServidor({ token: 'secreto', ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('cliente y servidor: el archivo y las opciones llegan al laminador', async (t) => {
  let visto;
  const url = await levantar(t, {
    laminar: async (archivo, opts) => {
      visto = { contenido: await readFile(archivo, 'utf8'), opts };
      return { precio: 285 };
    },
  });
  const r = await pedirCotizacion(
    Buffer.from('modelo'),
    { tipo: 'stl', altoCm: 15, unColor: true, descripcion: 'café' },
    { env: { COTIZAR_URL: url, ACP_CHAT_TOKEN: 'secreto' }, cadaMs: 10 },
  );
  assert.deepEqual(r, { precio: 285 });
  assert.equal(visto.contenido, 'modelo');
  assert.deepEqual(visto.opts, { altoCm: 15, soloUnColor: true, descripcion: 'café' });
});

test('sin el token no entra nada', async (t) => {
  const url = await levantar(t, { laminar: async () => assert.fail('no debía laminar') });
  assert.equal((await fetch(`${url}/salud`)).status, 401);
  assert.equal((await fetch(`${url}/cotizar?tipo=stl`, { method: 'POST', body: 'x' })).status, 401);
});

test('rechaza tipos raros y archivos enormes', async (t) => {
  const url = await levantar(t, { maxBytes: 4, laminar: async () => assert.fail('no debía laminar') });
  const post = (q) => fetch(`${url}/cotizar?${q}`, { method: 'POST', body: '123456', headers: { authorization: 'Bearer secreto' } });
  assert.equal((await post('tipo=exe')).status, 400);
  assert.equal((await post('tipo=stl')).status, 413);
});

test('reintenta mientras el box despierta', async () => {
  const respuestas = [
    new Response('', { status: 503 }),
    Response.json({ id: 'a' }, { status: 202 }),
    Response.json({ estado: 'en_proceso' }),
    Response.json({ estado: 'lista', resultado: { precio: 1 } }),
  ];
  const r = await pedirCotizacion(Buffer.from('x'), { tipo: 'stl' }, {
    env: { ACP_CHAT_BOX_ID: 'm_abc', ACP_CHAT_TOKEN: 't' },
    fetchImpl: async () => respuestas.shift(),
    esperar: async () => {},
  });
  assert.equal(r.precio, 1);
  assert.equal(urlCotizador({ ACP_CHAT_BOX_ID: 'm_abc' }), 'https://3200-abc.instabox.tech');
});

test('un archivo grande sube en partes y llega entero', async (t) => {
  let visto;
  const url = await levantar(t, {
    laminar: async (archivo) => {
      visto = await readFile(archivo, 'utf8');
      return { precio: 2 };
    },
  });
  const env = { COTIZAR_URL: url, ACP_CHAT_TOKEN: 'secreto' };
  await pedirCotizacion(Buffer.from('0123456789'), { tipo: 'stl' }, { env, porParte: 4, cadaMs: 10 });
  assert.equal(visto, '0123456789');
});

test('las partes también respetan el tamaño máximo', async (t) => {
  const url = await levantar(t, { maxBytes: 6, laminar: async () => assert.fail('no debía laminar') });
  const env = { COTIZAR_URL: url, ACP_CHAT_TOKEN: 'secreto' };
  await assert.rejects(pedirCotizacion(Buffer.from('0123456789'), { tipo: 'stl' }, { env, porParte: 4, cadaMs: 10 }), /413/);
});

test('un fallo al laminar llega al cliente', async (t) => {
  const url = await levantar(t, { laminar: async () => { throw new Error('boom'); } });
  const env = { COTIZAR_URL: url, ACP_CHAT_TOKEN: 'secreto' };
  await assert.rejects(pedirCotizacion(Buffer.from('x'), { tipo: 'stl' }, { env, cadaMs: 10 }), /no pude laminar/);
});
