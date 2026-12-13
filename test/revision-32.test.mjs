import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// #32: al recargar /pedido, si la consulta de estado falla o no contesta, aviso + reintento.
const html = readFileSync(new URL('../server/pedido.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
const hiddenAtStart = new Set([...html.matchAll(/id="([^"]+)"[^>]*\shidden\b/g)].map((m) => m[1]));
const settle = () => new Promise((r) => setImmediate(r));
const QR = 'data:image/png;base64,UVI=';
const ORDER = { orderId: 'o-1', numRef: '1234567', amount: 20, qrImage: QR, pieza: 'placa', iniciales: 'FM' };
const stored = { 'pedido:ultimo': 'o-1', 'pedido:o-1': JSON.stringify(ORDER) };

// El <script> real con un DOM mínimo; los timers se disparan a mano según su espera (ms).
function page({ search = '', storage = stored, estado }) {
  const store = new Map(Object.entries(storage));
  const fetches = [];
  let timers = [];
  const els = {};
  for (const id of ids) {
    const listeners = {};
    els[id] = {
      hidden: hiddenAtStart.has(id), textContent: '', src: '', disabled: false,
      addEventListener: (type, fn) => (listeners[type] = fn),
      fire: (type) => listeners[type]?.({ preventDefault() {} }),
      removeAttribute(name) { this[name] = ''; },
      focus() {}, reset() {},
    };
  }
  els.pedido.pieza = { value: 'placa' };
  els.pedido.iniciales = { value: 'fm' };
  const location = { search, pathname: '/pedido' };
  vm.runInNewContext(script, {
    document: { getElementById: (id) => els[id] },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    location,
    history: { replaceState: (_s, _t, url) => { const q = url.indexOf('?'); location.search = q >= 0 ? url.slice(q) : ''; } },
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    fetch: async (url) => {
      fetches.push(url);
      const r = await estado(url, fetches.length);
      return { ok: r.status < 400, status: r.status, json: async () => r.body };
    },
    Intl, URLSearchParams, JSON, encodeURIComponent,
  });
  // Dispara los timers con esa espera (p. ej. el tiempo límite de 8000 o el reintento de 5000).
  const fire = async (ms) => {
    const due = timers.filter((t) => t.ms === ms);
    timers = timers.filter((t) => t.ms !== ms);
    for (const t of due) await t.fn();
    await settle();
  };
  return { els, store, fetches, location, fire, waits: () => timers.map((t) => t.ms) };
}

const qrShown = (els) => !els.pago.hidden && !els['por-pagar'].hidden && !els.qr.hidden && Boolean(els.qr.src);
const notice = (els) => !els.consulta.hidden && !els['sin-estado'].hidden;
const blankForm = (els) => !els.pedido.hidden;

test('fallo de red o respuesta distinta de 200/404: aviso con reintento, sin QR ni formulario vacío', async () => {
  for (const estado of [
    async () => { throw new Error('sin red'); },
    async () => ({ status: 500, body: {} }),
    async () => ({ status: 502, body: null }),
    async () => ({ status: 429, body: {} }),
    async () => ({ status: 304, body: {} }),
    async () => ({ status: 200, body: {} }),
    async () => ({ status: 200, body: { status: 'raro' } }),
  ]) {
    const p = page({ estado });
    await settle();
    assert.equal(notice(p.els), true, 'se muestra el aviso');
    assert.match(p.els['consulta-msg'].textContent, /No pudimos confirmar/);
    assert.equal(qrShown(p.els), false);
    assert.equal(blankForm(p.els), false);
    assert.equal(p.els.reintentar.disabled, false);
    assert.ok(p.waits().includes(5000), 'queda programado un reintento automático');
    assert.equal(p.store.get('pedido:ultimo'), 'o-1', 'no se olvida el pedido');
  }
});

test('mientras se consulta no queda en blanco; sin respuesta, el tiempo límite lo vuelve aviso', async () => {
  const p = page({ estado: () => new Promise(() => {}) });
  await settle();
  assert.equal(p.els.consulta.hidden, false);
  assert.match(p.els['consulta-msg'].textContent, /Revisando/);
  assert.equal(qrShown(p.els), false);
  assert.equal(blankForm(p.els), false);
  assert.ok(p.waits().includes(8000), 'la consulta tiene tiempo límite');
  await p.fire(8000);
  assert.equal(notice(p.els), true);
  assert.equal(qrShown(p.els), false);
  assert.equal(blankForm(p.els), false);
});

test('reintento automático: se recupera y muestra el QR sólo al confirmar que sigue pendiente', async () => {
  const p = page({ search: '?pedido=o-1', estado: async (_u, n) => (n < 3 ? { status: 503, body: {} } : { status: 200, body: { status: 'pending' } }) });
  await settle();
  assert.equal(notice(p.els), true);
  await p.fire(5000); // 2.º intento, también falla
  assert.equal(notice(p.els), true);
  assert.equal(qrShown(p.els), false);
  await p.fire(5000); // 3.º intento: pending
  assert.equal(qrShown(p.els), true);
  assert.equal(p.els.consulta.hidden, true);
  assert.equal(p.els.numref.textContent, '1234567');
  assert.equal(p.fetches.length, 3);
});

test('botón «Reintentar»: un pedido pagado se recupera como pagado, sin QR; no duplica reintentos', async () => {
  let ok = false;
  const p = page({ estado: async () => (ok ? { status: 200, body: { status: 'paid' } } : { status: 500, body: {} }) });
  await settle();
  assert.equal(notice(p.els), true);
  ok = true;
  p.els.reintentar.fire('click');
  assert.equal(p.els.reintentar.disabled, true, 'deshabilitado mientras consulta');
  await settle();
  assert.equal(p.els.pagado.hidden, false);
  assert.equal(qrShown(p.els), false);
  assert.equal(p.els.consulta.hidden, true);
  await p.fire(5000); // el reintento automático viejo ya no consulta
  assert.equal(p.fetches.length, 2);
});

test('reintentar y resulta que el pedido no existe: regresa al formulario y lo olvida', async () => {
  const p = page({ estado: async (_u, n) => (n === 1 ? { status: 500, body: {} } : { status: 404, body: {} }) });
  await settle();
  p.els.reintentar.fire('click');
  await settle();
  assert.equal(blankForm(p.els), true);
  assert.equal(p.els.consulta.hidden, true);
  assert.equal(p.store.has('pedido:ultimo'), false);
});

test('desde el aviso «Hacer otro pedido»: formulario y ya no se consulta el pedido anterior', async () => {
  const p = page({ estado: async () => { throw new Error('sin red'); } });
  await settle();
  p.els['otro-sin-estado'].fire('click');
  assert.equal(blankForm(p.els), true);
  assert.equal(p.els.consulta.hidden, true);
  assert.equal(p.location.search, '');
  assert.equal(p.store.has('pedido:ultimo'), false);
  await p.fire(5000);
  await p.fire(8000);
  assert.equal(p.fetches.length, 1);
  assert.equal(blankForm(p.els), true);
});
