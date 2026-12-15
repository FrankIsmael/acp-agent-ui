import { createHmac } from 'node:crypto';
import express from 'express';
import { bearerOk } from './pey-orders.mjs';

// «Cama libre» desde el celular. El agente de impresión no toma otro trabajo hasta que el dueño
// confirma que retiró la pieza: el agente abre una «ronda» y pregunta por ella; el dueño la confirma
// en /cama con su llave (PRINT_OWNER_KEY), viendo una foto de la cama. Ni el cliente ni el agente de
// WhatsApp pueden confirmar. Con PRINT_OWNER_REF, cada ronda nueva le llega al dueño por WhatsApp con
// una liga que sólo sirve para esa ronda (nunca la llave). Todo vive en memoria: si el servidor reinicia, el agente vuelve a preguntar.

const VIVA_MS = 90_000; // una ronda que el agente dejó de preguntar ya no se muestra
const AVISO_REINTENTO_MS = 60_000; // si el WhatsApp falla, se reintenta al siguiente sondeo, sin inundar
const RONDA = /^[0-9a-f-]{36}$/;

export function bedRouter({
  agentTokens,
  ownerKey = process.env.PRINT_OWNER_KEY,
  notify,
  ownerRef = process.env.PRINT_OWNER_REF,
  publicUrl = process.env.PUBLIC_URL,
  now = Date.now,
  log = console,
}) {
  const router = express.Router();
  const rondas = new Map(); // agente → { ronda, desde, visto, libre, foto }

  const asAgent = (req, res, next) => {
    if (!ownerKey) return res.status(503).json({ error: 'confirmación remota no configurada (falta PRINT_OWNER_KEY)' });
    const header = req.get('authorization');
    req.agent = agentTokens.find((agent) => bearerOk(header, agent.token))?.name;
    if (!req.agent) return res.status(401).json({ error: 'token inválido' });
    next();
  };
  // Sale de la llave y la ronda: la liga sigue sirviendo si el servidor reinicia.
  const tokenDe = (ronda) => createHmac('sha256', ownerKey).update(ronda).digest('hex');
  const pendientes = () => [...rondas].filter(([, r]) => !r.libre && now() - r.visto < VIVA_MS);
  // La llave ve todas las rondas pendientes; la liga de un aviso, sólo la suya.
  const asOwner = (req, res, next) => {
    if (!ownerKey) return res.status(503).json({ error: 'confirmación remota no configurada (falta PRINT_OWNER_KEY)' });
    const header = req.get('authorization');
    req.visibles = bearerOk(header, ownerKey) ? pendientes() : pendientes().filter(([, r]) => bearerOk(header, tokenDe(r.ronda)));
    if (!bearerOk(header, ownerKey) && !req.visibles.length) return res.status(401).json({ error: 'llave inválida o liga vencida' });
    res.set('Cache-Control', 'no-store');
    next();
  };
  const buscar = (req) => req.visibles.find(([, r]) => r.ronda === req.params.ronda)?.[1];

  // Devuelve true si el aviso salió (o no hay nada que avisar); false si falló y conviene reintentar.
  const avisar = async (ronda) => {
    if (!notify || !ownerRef || !publicUrl) return true;
    const confirmUrl = `${publicUrl.replace(/\/+$/, '')}/cama#t=${tokenDe(ronda)}`;
    try {
      await notify({
        ghostyRef: ownerRef,
        text: `La impresora espera: retira la pieza y confirma en ${confirmUrl}`,
        aviso: { tipo: 'cama', folio: `cama-${ronda.slice(0, 8)}`, confirmUrl },
      });
      return true;
    } catch (error) {
      log.error?.(`[print] no se avisó al dueño que la cama espera: ${error.message}`);
      return false;
    }
  };

  router.post('/api/agent/cama', asAgent, express.json({ limit: '1kb' }), (req, res) => {
    const ronda = String(req.body?.ronda ?? '');
    if (!RONDA.test(ronda)) return res.status(400).json({ error: 'ronda inválida' });
    let actual = rondas.get(req.agent);
    if (actual?.ronda !== ronda) {
      rondas.set(req.agent, (actual = { ronda, desde: now(), libre: false, avisado: false, avisoEn: -Infinity }));
    }
    // El aviso va en segundo plano (el agente no espera al WhatsApp) y se reintenta en cada sondeo hasta que salga.
    if (!actual.avisado && now() - actual.avisoEn >= AVISO_REINTENTO_MS) {
      actual.avisoEn = now();
      const ref = actual;
      void avisar(ronda).then((ok) => { ref.avisado = ok; });
    }
    actual.visto = now();
    res.json({ libre: actual.libre });
  });

  router.put('/api/agent/cama/:ronda/foto', asAgent, express.raw({ type: 'image/jpeg', limit: '8mb' }), (req, res) => {
    const actual = rondas.get(req.agent);
    if (actual?.ronda !== req.params.ronda) return res.status(404).json({ error: 'ronda desconocida' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(415).json({ error: 'se espera image/jpeg' });
    actual.foto = { body: req.body, tomada: now() };
    res.json({ ok: true });
  });

  router.get('/api/cama', asOwner, (req, res) => {
    res.json({ pendientes: req.visibles.map(([agente, r]) => ({ agente, ronda: r.ronda, desde: r.desde, foto: r.foto?.tomada ?? null })) });
  });

  router.get('/api/cama/:ronda/foto', asOwner, (req, res) => {
    const foto = buscar(req)?.foto;
    if (!foto) return res.status(404).json({ error: 'sin foto' });
    res.type('image/jpeg').send(foto.body);
  });

  // Sólo POST: la vista previa de ligas de un chat hace GET y no debe poder confirmar nada.
  router.post('/api/cama/:ronda/libre', asOwner, (req, res) => {
    const actual = buscar(req);
    if (!actual) return res.status(404).json({ error: 'esa confirmación ya no está pendiente' });
    actual.libre = true;
    log.log?.('[print] cama confirmada libre desde la página');
    res.json({ ok: true });
  });

  router.get('/cama', (_req, res) => res.type('html').send(PAGINA));

  return router;
}

// La llave viaja en el «#» de la liga (no llega a los logs del servidor) y se guarda en el celular.
const PAGINA = `<!doctype html>
<html lang="es">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Cama de la impresora</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0 auto; max-width: 32rem; padding: 1rem; }
  img { width: 100%; border-radius: .5rem; }
  button { width: 100%; padding: 1rem; font-size: 1.1rem; }
</style>
<h1>Cama de la impresora</h1>
<p id="estado">Cargando…</p>
<img id="foto" alt="Foto de la cama" hidden>
<p><button id="libre" hidden>Ya retiré la pieza: cama libre</button></p>
<script>
  // #t=... es la liga de un aviso (sirve una vez, no se guarda); #<llave> es la del dueño.
  const hash = decodeURIComponent(location.hash.slice(1));
  const deAviso = hash.startsWith('t=') ? hash.slice(2) : null;
  if (hash) {
    if (!deAviso) localStorage.setItem('llaveCama', hash);
    history.replaceState(null, '', location.pathname); // el token no se queda en la barra ni en el historial
  }
  const $ = (id) => document.getElementById(id);
  // La liga de aviso manda mientras sirva; si ya venció, se usa la llave guardada.
  let usaAviso = Boolean(deAviso);
  const api = (path, options = {}) => fetch(path, { ...options, headers: { Authorization: 'Bearer ' + (usaAviso ? deAviso : localStorage.getItem('llaveCama')) } });
  let ronda = null;
  let fotoVista = null;
  async function revisar() {
    try {
      let response = await api('/api/cama');
      if (response.status === 401 && usaAviso && localStorage.getItem('llaveCama')) {
        usaAviso = false;
        response = await api('/api/cama');
      }
      if (!response.ok) throw new Error(response.status === 401 ? usaAviso ? 'Esta liga ya no sirve: se confirmó o la impresora ya no espera.' : 'Llave inválida: abre la liga con #tu-llave.' : 'El servidor respondió ' + response.status);
      const [pendiente] = (await response.json()).pendientes;
      ronda = pendiente?.ronda ?? null;
      $('libre').hidden = !pendiente;
      $('estado').textContent = pendiente
        ? 'La impresora espera. Retira la pieza cuando haya enfriado.' + (pendiente.foto ? ' Foto de las ' + new Date(pendiente.foto).toLocaleTimeString() + '.' : ' Aún sin foto.')
        : 'Nada que confirmar ahora (o el agente está apagado).';
      if (!pendiente?.foto) { $('foto').hidden = true; fotoVista = null; return; }
      if (pendiente.foto !== fotoVista) {
        const foto = await api('/api/cama/' + ronda + '/foto');
        if (!foto.ok) return;
        URL.revokeObjectURL($('foto').src);
        $('foto').src = URL.createObjectURL(await foto.blob());
        $('foto').hidden = false;
        fotoVista = pendiente.foto;
      }
    } catch (error) {
      $('estado').textContent = error.message;
      $('libre').hidden = true;
    }
  }
  $('libre').onclick = async () => {
    $('libre').disabled = true;
    await api('/api/cama/' + ronda + '/libre', { method: 'POST' }).catch(() => {});
    $('libre').disabled = false;
    await revisar();
  };
  (async function ciclo() {
    await revisar();
    setTimeout(ciclo, 5000);
  })();
</script>
</html>`;
