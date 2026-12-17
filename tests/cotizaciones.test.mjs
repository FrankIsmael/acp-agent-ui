import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { cotizacionesRouter, solicitudService } from '../server/cotizaciones.mjs';
import { hookBody } from '../server/ghosty-hook.mjs';
import { PeyDb } from '../server/pey-db.mjs';

const KEY = 'llave-dueno';
const silent = { log() {}, warn() {}, error() {} };
const RESULTADO = { altoCm: 15, colores: 2, gramos: 114, horas: 7, costos: { material: 100, luz: 10, maquina: 700, mano_obra: 100 }, costo: 910, precio: 1370 };
const tick = () => new Promise((r) => setImmediate(r));

async function setup({ laminar = async () => RESULTADO, falla = false } = {}) {
  const db = new PeyDb(':memory:');
  const avisos = [];
  const notify = async (aviso) => {
    if (falla && aviso.aviso.tipo === 'cotizacion') throw new Error('caído');
    avisos.push(aviso);
  };
  const solicitar = solicitudService({ db: () => db, notify, ownerKey: KEY, ownerRef: 'wa:1', publicUrl: 'https://ejemplo.mx/', log: silent });
  const app = express().use(cotizacionesRouter({ db: () => db, notify, laminar, ownerKey: KEY, log: silent }));
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const req = (path, { token = KEY, json, body, method = json || body ? 'POST' : 'GET' } = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': json ? 'application/json' : 'application/octet-stream' },
      body: json ? JSON.stringify(json) : body,
    });
  return { db, avisos, solicitar, req, close: () => new Promise((r) => server.close(r)) };
}

const pedido = { ghostyRef: 'wa:5215550001111', descripcion: 'figura café', altoCm: 15 };

test('solicitud: avisa al dueño con una liga que sólo ve su solicitud', async () => {
  const t = await setup();
  try {
    const { folio } = t.solicitar(pedido);
    t.solicitar({ ...pedido, ghostyRef: 'wa:2' });
    const [{ ghostyRef, aviso }] = t.avisos;
    assert.equal(ghostyRef, 'wa:1');
    assert.equal(aviso.folio, folio);
    assert.equal(aviso.resumen, 'figura café, 15 cm');
    const token = new URL(aviso.confirmUrl).hash.slice(3);
    const { cotizaciones } = await (await t.req('/api/cotizaciones', { token })).json();
    assert.deepEqual(cotizaciones.map((c) => c.folio), [folio]);
    const otra = t.db.cotizacionesTodas().find((c) => c.ghosty_ref === 'wa:2').id;
    assert.equal((await t.req(`/api/cotizaciones/${otra}/descartar`, { token, method: 'POST' })).status, 404);
    assert.equal((await t.req('/api/cotizaciones', { token: 'mala' })).status, 401);
  } finally {
    await t.close();
  }
});

test('solicitud: valida y limita por conversación', async () => {
  const t = await setup();
  try {
    assert.ok(t.solicitar({ ...pedido, ghostyRef: 'web:x' }).error);
    assert.ok(t.solicitar({ ...pedido, descripcion: ' ' }).error);
    assert.ok(t.solicitar({ ...pedido, altoCm: -1 }).error);
    for (let i = 0; i < 3; i++) assert.ok(t.solicitar(pedido).folio);
    assert.match(t.solicitar(pedido).error, /pendientes/);
    assert.ok(solicitudService({ db: () => t.db, notify: async () => {}, ownerKey: '' })(pedido).error);
  } finally {
    await t.close();
  }
});

test('subir, laminar y aprobar: al cliente sólo le llegan precio, medida, colores y vigencia', async () => {
  const t = await setup();
  try {
    t.solicitar(pedido);
    const [{ id }] = t.db.cotizacionesTodas();
    assert.equal((await t.req(`/api/cotizaciones/${id}/aprobar`, { json: { precio: 300 } })).status, 409);
    assert.equal((await t.req(`/api/cotizaciones/${id}/modelo?tipo=3mf&alto=15`, { body: 'x' })).status, 202);
    await tick();
    assert.equal((await t.req(`/api/cotizaciones/${id}/aprobar`, { json: { precio: 1.5 } })).status, 400);
    assert.equal((await t.req(`/api/cotizaciones/${id}/aprobar`, { json: { precio: 300 } })).status, 200);
    const cliente = t.avisos.at(-1);
    assert.deepEqual(hookBody(cliente), {
      ghostyRef: pedido.ghostyRef, status: 'cotizacion', numRef: `cot-${id}`, precio: 300, moneda: 'MXN', altoCm: 15, colores: 2, vigenciaDias: 7,
    });
    assert.equal((await t.req(`/api/cotizaciones/${id}/aprobar`, { json: { precio: 300 } })).status, 404);
  } finally {
    await t.close();
  }
});

test('si falla el laminado o el envío, la solicitud sigue abierta', async () => {
  let fallaLaminado = true;
  const t = await setup({ falla: true, laminar: async () => { if (fallaLaminado) throw new Error('archivo roto'); return RESULTADO; } });
  try {
    t.solicitar(pedido);
    const [{ id }] = t.db.cotizacionesTodas();
    await t.req(`/api/cotizaciones/${id}/modelo?tipo=stl`, { body: 'x' });
    await tick();
    assert.equal(t.db.cotizacionesTodas()[0].estado, 'error');
    fallaLaminado = false;
    await t.req(`/api/cotizaciones/${id}/modelo?tipo=stl`, { body: 'x' });
    await tick();
    assert.equal((await t.req(`/api/cotizaciones/${id}/aprobar`, { json: { precio: 300 } })).status, 502);
    assert.equal(t.db.cotizacionesTodas()[0].estado, 'por_aprobar');
  } finally {
    await t.close();
  }
});
