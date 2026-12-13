import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// Corre el <script> de server/pedido.html con un DOM mínimo, fetch y localStorage falsos.
const html = readFileSync(new URL('../server/pedido.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
const hiddenAtStart = new Set([...html.matchAll(/id="([^"]+)"[^>]*\shidden\b/g)].map((m) => m[1]));

function page({ search = '', storage = {}, estado = () => ({ status: 200, body: { status: 'pending' } }), created } = {}) {
  const store = new Map(Object.entries(storage));
  const timers = [];
  const fetches = [];
  const els = {};
  for (const id of ids) {
    const listeners = {};
    els[id] = {
      id,
      hidden: hiddenAtStart.has(id),
      textContent: '',
      src: '',
      disabled: false,
      addEventListener: (type, fn) => (listeners[type] = fn),
      fire: (type) => listeners[type]?.({ preventDefault() {} }),
      removeAttribute(name) { this[name] = ''; },
      focus() {},
      reset() {},
    };
  }
  els.pedido.pieza = { value: 'placa' };
  els.pedido.iniciales = { value: 'fm' };
  const location = { search, pathname: '/pedido' };
  const ctx = {
    document: { getElementById: (id) => els[id] },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    location,
    history: { replaceState: (_s, _t, url) => { const q = url.indexOf('?'); location.search = q >= 0 ? url.slice(q) : ''; } },
    setTimeout: (fn) => timers.push(fn),
    fetch: async (url, opts = {}) => {
      fetches.push({ url, method: opts.method ?? 'GET' });
      const r = url === '/api/pedidos/web' ? { status: 201, body: created } : estado(url);
      return { ok: r.status < 400, status: r.status, json: async () => r.body };
    },
    Intl, URLSearchParams, JSON, encodeURIComponent,
  };
  vm.runInNewContext(script, ctx);
  const settle = () => new Promise((r) => setImmediate(r));
  const tick = async () => { const fns = timers.splice(0); for (const fn of fns) await fn(); await settle(); };
  return { els, store, fetches, location, settle, tick };
}

const QR = 'data:image/png;base64,UVI=';
const ORDER = { orderId: 'o-1', numRef: '1234567', amount: 20, qrImage: QR };
const visibleQr = (els) => !els.pago.hidden && !els['por-pagar'].hidden && !els.qr.hidden && Boolean(els.qr.src);

test('pedido nuevo: muestra el QR y, al llegar status paid, lo oculta y dice «Pagado»', async () => {
  let status = 'pending';
  const p = page({ created: ORDER, estado: () => ({ status: 200, body: { status } }) });
  await p.settle();
  p.els.pedido.fire('submit');
  await p.settle();
  assert.equal(visibleQr(p.els), true);
  assert.equal(p.location.search, '?pedido=o-1');
  await p.tick(); // sigue pendiente
  assert.equal(visibleQr(p.els), true);
  status = 'paid';
  await p.tick();
  assert.equal(visibleQr(p.els), false);
  assert.equal(p.els['por-pagar'].hidden, true);
  assert.equal(p.els.qr.src, '');
  assert.equal(p.els.pagado.hidden, false);
  assert.match(p.els.listo.textContent, /Pago confirmado, imprimiendo tu placa FM/);
  // El QR del pedido pagado ya no queda guardado en el navegador.
  assert.equal(JSON.parse(p.store.get('pedido:o-1')).qrImage, undefined);
});

test('recargar un pedido ya pagado: consulta el estado primero y nunca muestra el QR', async () => {
  for (const search of ['?pedido=o-1', '']) {
    const p = page({
      search,
      storage: { 'pedido:ultimo': 'o-1', 'pedido:o-1': JSON.stringify({ ...ORDER, pieza: 'llavero', iniciales: 'AB' }) },
      estado: (url) => (assert.equal(url, '/api/pedidos/o-1/estado'), { status: 200, body: { status: 'paid' } }),
    });
    assert.equal(visibleQr(p.els), false, 'no hay QR mientras se consulta el estado');
    await p.settle();
    assert.equal(visibleQr(p.els), false);
    assert.equal(p.els.qr.src, '');
    assert.equal(p.els.pagado.hidden, false);
    assert.equal(p.els.pedido.hidden, true);
    assert.match(p.els.listo.textContent, /llavero AB/);
    assert.deepEqual(p.fetches, [{ url: '/api/pedidos/o-1/estado', method: 'GET' }]);
  }
});

test('recargar un pedido pendiente vuelve a mostrar su QR; uno inexistente regresa al formulario', async () => {
  const pending = page({ search: '?pedido=o-1', storage: { 'pedido:o-1': JSON.stringify({ ...ORDER, pieza: 'placa', iniciales: 'FM' }) } });
  await pending.settle();
  assert.equal(visibleQr(pending.els), true);
  assert.equal(pending.els.numref.textContent, '1234567');

  const gone = page({ search: '?pedido=o-9', storage: { 'pedido:ultimo': 'o-9' }, estado: () => ({ status: 404, body: {} }) });
  await gone.settle();
  assert.equal(visibleQr(gone.els), false);
  assert.equal(gone.els.pedido.hidden, false);
  assert.equal(gone.store.has('pedido:ultimo'), false);
});

test('«Hacer otro pedido» tras pagar: vuelve al formulario y crea un pedido nuevo con su propio QR', async () => {
  const p = page({
    search: '?pedido=o-1',
    storage: { 'pedido:o-1': JSON.stringify({ orderId: 'o-1', status: 'paid' }) },
    estado: (url) => ({ status: 200, body: { status: url.includes('o-1') ? 'paid' : 'pending' } }),
    created: { orderId: 'o-2', numRef: '7654321', amount: 20, qrImage: 'data:image/png;base64,T1RSTw==' },
  });
  await p.settle();
  p.els.otro.fire('click');
  assert.equal(p.els.pedido.hidden, false);
  assert.equal(p.location.search, '');
  assert.equal(p.store.has('pedido:ultimo'), false);
  p.els.pedido.fire('submit');
  await p.settle();
  assert.equal(visibleQr(p.els), true);
  assert.equal(p.els.qr.src, 'data:image/png;base64,T1RSTw==');
  assert.equal(p.els.numref.textContent, '7654321');
  assert.equal(p.location.search, '?pedido=o-2');
});

test('dejar un pedido pendiente: su pago tardío ya no tapa el formulario ni el pedido nuevo', async () => {
  const p = page({
    search: '?pedido=o-1',
    storage: { 'pedido:o-1': JSON.stringify(ORDER) },
    estado: (url) => ({ status: 200, body: { status: url.includes('o-1') && paid ? 'paid' : 'pending' } }),
  });
  let paid = false;
  await p.settle();
  p.els['new-order'].fire('click');
  assert.equal(p.els.pedido.hidden, false);
  assert.equal(p.location.search, '');
  paid = true;
  await p.tick();
  assert.equal(p.els.pedido.hidden, false);
  assert.equal(p.els.pago.hidden, true);
  assert.equal(p.fetches.length, 1, 'no se sigue consultando el pedido abandonado');
});
