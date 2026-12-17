import { createHmac } from 'node:crypto';
import express from 'express';
import { pedirCotizacion } from './cotizador.mjs';
import { bearerOk, isWebRef } from './pey-orders.mjs';

// Cotización de piezas a la medida:
// el agente de WhatsApp registra la solicitud → al dueño le llega una liga privada → sube el
// .3mf/.stl, el box lo lamina → revisa el desglose, ajusta el precio y aprueba → al cliente le
// llega sólo precio, medida, colores y vigencia. Ningún precio sale sin que el dueño apruebe.

const MAX_ABIERTAS = 3; // por conversación, para que un chat no inunde al dueño
const VENTANA_MS = 7 * 24 * 60 * 60_000;
const MAX_MODELO = '200mb';
const MAX_PRECIO = 100_000;
const VIGENCIA_DIAS = 7;

const folioDe = (id) => `cot-${id}`;
const tokenDe = (key, id) => createHmac('sha256', key).update(`cotizacion:${id}`).digest('hex');
const altoValido = (alto) => Number.isFinite(alto) && alto > 0 && alto <= 100;

/** Registra solicitudes y avisa al dueño; lo usa la herramienta MCP solicitar_cotizacion. */
export function solicitudService({
  db,
  notify,
  ownerKey = process.env.PRINT_OWNER_KEY,
  ownerRef = process.env.PRINT_OWNER_REF,
  publicUrl = process.env.PUBLIC_URL,
  now = Date.now,
  log = console,
}) {
  return ({ ghostyRef, descripcion, altoCm, unColor } = {}) => {
    if (!ownerKey || !ownerRef || !publicUrl || !notify) return { error: 'La cotización a la medida no está configurada: pasa el caso a una persona.' };
    const ref = typeof ghostyRef === 'string' ? ghostyRef.trim() : '';
    const texto = typeof descripcion === 'string' ? descripcion.trim() : '';
    if (!ref || ref.length > 200 || isWebRef(ref)) return { error: 'Entrada inválida: falta el ghostyRef de la conversación' };
    if (!texto || texto.length > 300) return { error: 'Entrada inválida: descripcion de 1 a 300 caracteres' };
    if (altoCm !== undefined && !altoValido(altoCm)) return { error: 'Entrada inválida: altoCm es un número de 0 a 100' };
    if (db().cotizacionesRecientes(ref, now() - VENTANA_MS) >= MAX_ABIERTAS) {
      return { error: `Esta conversación ya tiene ${MAX_ABIERTAS} cotizaciones pendientes: espera la respuesta.` };
    }
    const id = db().insertCotizacion({ ghostyRef: ref, descripcion: texto, altoCm, unColor: unColor === true, now: now() });
    const confirmUrl = `${publicUrl.replace(/\/+$/, '')}/cotizaciones#t=${tokenDe(ownerKey, id)}`;
    const resumen = [texto, altoCm ? `${altoCm} cm` : null, unColor === true ? 'un color' : null].filter(Boolean).join(', ');
    // En segundo plano: el agente no espera al WhatsApp del dueño. La solicitud ya está en /cotizaciones.
    void Promise.resolve(notify({ ghostyRef: ownerRef, aviso: { tipo: 'solicitud', folio: folioDe(id), confirmUrl, resumen } })).catch((error) => {
      log.error?.(`[cotizar] no se avisó al dueño de ${folioDe(id)}: ${error.message}`);
    });
    return { folio: folioDe(id) };
  };
}

/** Página del dueño (/cotizaciones) y su API. */
const quoteVersion = (r) => [r.precio, r.altoCm, r.colores].join('|');

export function cotizacionesRouter({ db, notify, laminar = pedirCotizacion, ownerKey = process.env.PRINT_OWNER_KEY, log = console }) {
  const router = express.Router();
  const ocupadas = new Set(); // ids laminando o enviándose; si el servidor reinicia, se puede volver a subir

  // La llave ve todo lo abierto; la liga de un aviso, sólo su solicitud.
  const asOwner = (req, res, next) => {
    if (!ownerKey) return res.status(503).json({ error: 'cotizaciones sin configurar (falta PRINT_OWNER_KEY)' });
    const header = req.get('authorization');
    const todas = bearerOk(header, ownerKey);
    req.visibles = todas ? db().cotizacionesAbiertas() : db().cotizacionesTodas().filter((c) => bearerOk(header, tokenDe(ownerKey, c.id)));
    if (!todas && !req.visibles.length) return res.status(401).json({ error: 'llave o liga inválida' });
    res.set('Cache-Control', 'no-store');
    next();
  };
  // La solicitud de la URL, sólo si es visible y todavía no se envió ni se descartó.
  // Lee la base cada vez: se repite después de recibir el cuerpo, que puede tardar.
  const abierta = (req, res, next) => {
    const visible = req.visibles.some((x) => x.id === req.params.id);
    const c = visible && db().cotizacionesTodas().find((x) => x.id === req.params.id);
    if (!c) return res.status(404).json({ error: 'esa solicitud no existe' });
    if (c.estado === 'enviada' || c.estado === 'descartada') return res.status(409).json({ error: `esa solicitud ya está ${c.estado}` });
    if (ocupadas.has(c.id)) return res.status(409).json({ error: 'esa solicitud se está procesando' });
    req.cotizacion = c;
    next();
  };

  router.get('/api/cotizaciones', asOwner, (req, res) => {
    res.json({
      cotizaciones: req.visibles.map((c) => ({
        id: c.id,
        folio: folioDe(c.id),
        estado: c.estado === 'laminando' && !ocupadas.has(c.id) ? 'error' : c.estado,
        error: c.estado === 'laminando' && !ocupadas.has(c.id) ? 'se interrumpió: vuelve a subir el modelo' : c.error,
        descripcion: c.descripcion,
        altoCm: c.alto_cm,
        unColor: Boolean(c.un_color),
        resultado: c.resultado ? JSON.parse(c.resultado) : null,
        precio: c.precio,
      })),
    });
  });

  // asOwner va antes de express.raw: sin llave no se lee el archivo.
  router.post('/api/cotizaciones/:id/modelo', asOwner, abierta, express.raw({ type: 'application/octet-stream', limit: MAX_MODELO }), abierta, (req, res) => {
    const { id } = req.cotizacion;
    const tipo = String(req.query.tipo ?? '');
    const alto = req.query.alto ? Number(req.query.alto) : undefined;
    if (tipo !== '3mf' && tipo !== 'stl') return res.status(400).json({ error: 'sube un .3mf o un .stl' });
    if (alto !== undefined && !altoValido(alto)) return res.status(400).json({ error: 'altura inválida' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(415).json({ error: 'archivo vacío' });
    ocupadas.add(id);
    const unColor = req.query.un_color === '1';
    db().actualizarCotizacion(id, { estado: 'laminando', alto_cm: alto ?? null, un_color: unColor ? 1 : 0, resultado: null, error: null });
    void (async () => {
      try {
        const resultado = await laminar(req.body, { tipo, altoCm: alto, unColor });
        db().actualizarCotizacion(id, { estado: 'por_aprobar', resultado: JSON.stringify(resultado) });
      } catch (error) {
        log.error?.(`[cotizar] ${folioDe(id)} no se laminó: ${error.message}`);
        db().actualizarCotizacion(id, { estado: 'error', error: error.message.slice(0, 300) });
      } finally {
        ocupadas.delete(id);
      }
    })();
    res.status(202).json({ ok: true });
  });

  router.post('/api/cotizaciones/:id/aprobar', asOwner, abierta, express.json({ limit: '1kb' }), abierta, async (req, res) => {
    const c = req.cotizacion;
    const precio = req.body?.precio;
    if (c.estado !== 'por_aprobar') return res.status(409).json({ error: 'primero sube el modelo' });
    if (!Number.isInteger(precio) || precio <= 0 || precio > MAX_PRECIO) return res.status(400).json({ error: 'precio en pesos, sin decimales' });
    // Otra pestaña pudo volver a cotizar: no se envía un precio decidido sobre un desglose viejo.
    const { visto } = req.body;
    if (visto !== undefined && visto !== quoteVersion(JSON.parse(c.resultado))) {
      return res.status(409).json({ error: 'la cotización cambió: revisa el nuevo desglose' });
    }
    ocupadas.add(c.id);
    const { altoCm, colores } = JSON.parse(c.resultado);
    try {
      if (!notify) throw new Error('sin aviso configurado');
      // Sólo esto llega al cliente: nunca costos.
      await notify({ ghostyRef: c.ghosty_ref, aviso: { tipo: 'cotizacion', folio: folioDe(c.id), precio, altoCm, colores, vigenciaDias: VIGENCIA_DIAS } });
      db().actualizarCotizacion(c.id, { estado: 'enviada', precio });
      res.json({ ok: true });
    } catch (error) {
      log.error?.(`[cotizar] ${folioDe(c.id)} no se envió al cliente: ${error.message}`);
      res.status(502).json({ error: 'no se pudo enviar al cliente; intenta de nuevo o escríbele tú' });
    } finally {
      ocupadas.delete(c.id);
    }
  });

  router.post('/api/cotizaciones/:id/descartar', asOwner, abierta, (req, res) => {
    db().actualizarCotizacion(req.cotizacion.id, { estado: 'descartada' });
    res.json({ ok: true });
  });

  router.get('/cotizaciones', (_req, res) => res.type('html').send(PAGINA));

  return router;
}

// Lo del cliente (descripción) entra a la página sólo con textContent.
const PAGINA = `<!doctype html>
<html lang="es">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Cotizaciones</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0 auto; max-width: 32rem; padding: 1rem; }
  section { border: 1px solid #8886; border-radius: .5rem; padding: 1rem; margin-bottom: 1rem; }
  input:not([type=checkbox]), button { box-sizing: border-box; width: 100%; padding: .75rem; font-size: 1rem; margin: .25rem 0; }
  table { width: 100%; } td:last-child { text-align: right; }
  .aviso { border-left: 4px solid #d97706; padding-left: .5rem; }
</style>
<h1>Cotizaciones</h1>
<p id="estado">Cargando…</p>
<div id="lista"></div>
<script>
  // #t=... es la liga de un aviso (vale para una solicitud); #<llave> es la del dueño.
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash) {
    if (hash.startsWith('t=')) sessionStorage.setItem('ligaCotizacion', hash.slice(2));
    else { localStorage.setItem('llaveCama', hash); sessionStorage.removeItem('ligaCotizacion'); }
    history.replaceState(null, '', location.pathname);
  }
  const $ = (id) => document.getElementById(id);
  const api = (path, options = {}) => fetch(path, { ...options, headers: { ...options.headers, Authorization: 'Bearer ' + (sessionStorage.getItem('ligaCotizacion') || localStorage.getItem('llaveCama')) } });
  const nodo = (tag, props = {}, hijos = []) => { const n = Object.assign(document.createElement(tag), props); n.append(...hijos); return n; };
  const pesos = (n) => '$' + n.toFixed(2);
  const tarjetas = new Map(); // id → { firma, nodo }

  async function accion(boton, path, options) {
    boton.disabled = true;
    try {
      const res = await api(path, options);
      if (!res.ok) alert((await res.json().catch(() => ({}))).error || 'El servidor respondió ' + res.status);
    } catch (error) { alert(error.message); }
    boton.disabled = false;
    const seccion = boton.closest('section');
    if (seccion) tarjetas.delete(seccion.dataset.id);
    await revisar();
  }

  function subida(c) {
    const archivo = nodo('input', { type: 'file', accept: '.3mf,.stl' });
    const alto = nodo('input', { type: 'number', step: '0.1', min: '0.1', placeholder: 'Altura en cm (vacío: como viene)', value: c.altoCm ?? '' });
    const unColor = nodo('input', { type: 'checkbox', checked: c.unColor });
    const boton = nodo('button', { textContent: c.resultado ? 'Volver a cotizar' : 'Cotizar' });
    boton.onclick = () => {
      const f = archivo.files[0];
      if (!f) return alert('Elige el archivo .3mf o .stl');
      const q = new URLSearchParams({ tipo: f.name.toLowerCase().endsWith('.3mf') ? '3mf' : 'stl' });
      if (alto.value) q.set('alto', alto.value);
      if (unColor.checked) q.set('un_color', '1');
      boton.textContent = 'Subiendo…';
      accion(boton, '/api/cotizaciones/' + c.id + '/modelo?' + q, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
    };
    return [archivo, alto, nodo('label', {}, [unColor, ' Imprimir en un color']), boton];
  }

  function desglose(c) {
    const r = c.resultado;
    const filas = [['Material', r.costos.material], ['Luz', r.costos.luz], ['Máquina', r.costos.maquina], ['Mano de obra', r.costos.mano_obra], ['Costo', r.costo], ['Precio sugerido', r.precio]];
    const precio = nodo('input', { type: 'number', step: '1', min: '1', value: r.precio });
    const boton = nodo('button', { textContent: 'Aprobar y enviar al cliente' });
    boton.onclick = () => {
      if (!confirm('Se le manda al cliente $' + precio.value + ' MXN. ¿Enviar?')) return;
      accion(boton, '/api/cotizaciones/' + c.id + '/aprobar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ precio: Number(precio.value), visto: [r.precio, r.altoCm, r.colores].join('|') }) });
    };
    return [
      nodo('p', { textContent: r.altoCm + ' cm · ' + r.colores + ' color(es) · ' + r.gramos.toFixed(1) + ' g · ' + r.horas.toFixed(2) + ' h' }),
      nodo('table', {}, filas.map(([k, v]) => nodo('tr', {}, [nodo('td', { textContent: k }), nodo('td', { textContent: pesos(v) })]))),
      nodo('label', { textContent: 'Precio para el cliente (MXN)' }),
      precio,
      boton,
    ];
  }

  function tarjeta(c) {
    const descartar = nodo('button', { textContent: 'Descartar' });
    descartar.onclick = () => { if (confirm('¿Descartar esta solicitud?')) accion(descartar, '/api/cotizaciones/' + c.id + '/descartar', { method: 'POST' }); };
    const hijos = [nodo('h2', { textContent: c.folio }), nodo('p', { textContent: c.descripcion })];
    if (c.estado === 'enviada') hijos.push(nodo('p', { textContent: 'Enviada al cliente: $' + c.precio + ' MXN.' }));
    else if (c.estado === 'descartada') hijos.push(nodo('p', { textContent: 'Descartada.' }));
    else if (c.estado === 'laminando') hijos.push(nodo('p', { textContent: 'Laminando en el box… tarda uno o dos minutos.' }));
    else {
      if (c.estado === 'error') hijos.push(nodo('p', { className: 'aviso', textContent: 'No se pudo cotizar: ' + c.error }));
      if (c.resultado) hijos.push(...desglose(c));
      hijos.push(...subida(c), descartar);
    }
    const seccion = nodo('section', {}, hijos);
    seccion.dataset.id = c.id;
    return seccion;
  }

  async function revisar() {
    try {
      const res = await api('/api/cotizaciones');
      if (!res.ok) throw new Error(res.status === 401 ? 'Liga o llave inválida: abre la liga con #tu-llave.' : 'El servidor respondió ' + res.status);
      const { cotizaciones } = await res.json();
      $('estado').textContent = cotizaciones.length ? '' : 'No hay solicitudes pendientes.';
      // Sólo se redibuja la tarjeta que cambió: las demás conservan el archivo elegido y el precio escrito.
      const nodos = cotizaciones.map((c) => {
        const firma = JSON.stringify(c);
        let t = tarjetas.get(c.id);
        if (!t || t.firma !== firma) tarjetas.set(c.id, (t = { firma, nodo: tarjeta(c) }));
        return t.nodo;
      });
      const actuales = [...$('lista').children];
      if (nodos.length !== actuales.length || nodos.some((n, i) => n !== actuales[i])) $('lista').replaceChildren(...nodos);
    } catch (error) {
      $('estado').textContent = error.message;
    }
  }
  (async function ciclo() {
    await revisar();
    setTimeout(ciclo, 5000);
  })();
</script>
</html>`;
