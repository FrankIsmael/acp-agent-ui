import express from 'express';
import { bearerOk } from './pey-orders.mjs';

// Transmisión pública de la cámara. El servidor no abre la impresora: el agente, en la red
// local, empuja JPEG sólo después de que el dueño pide «en vivo» (terminal o /en-vivo/control).
// Quien entra a /en-vivo recibe la imagen y el texto de los servicios. Si dejan de llegar
// cuadros, la sesión se apaga sola y no se conserva el último.

const STALE_MS = 8_000;
const MAX_VIEWERS = 50;
const MAX_BUFFERED_BYTES = 1024 * 1024;

export function liveRouter({
  agentTokens,
  ownerKey = process.env.PRINT_OWNER_KEY,
  now = Date.now,
  staleMs = STALE_MS,
  maxViewers = MAX_VIEWERS,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
  log = console,
}) {
  const router = express.Router();
  let desired = false;
  let frame = null;
  let lastFrameAt = -Infinity;
  const viewers = new Set();

  const asAgent = (req, res, next) => {
    const header = req.get('authorization');
    if (!agentTokens.some((agent) => bearerOk(header, agent.token))) return res.status(401).json({ error: 'token inválido' });
    next();
  };
  const asOwner = (req, res, next) => {
    if (!ownerKey) return res.status(503).json({ error: 'control no configurado (falta PRINT_OWNER_KEY)' });
    if (!bearerOk(req.get('authorization'), ownerKey)) return res.status(401).json({ error: 'llave inválida' });
    res.set('Cache-Control', 'no-store');
    next();
  };
  const endViewers = () => {
    for (const res of viewers) res.end();
    viewers.clear();
  };
  const fresh = () => Boolean(frame) && now() - lastFrameAt < staleMs;
  const expire = () => {
    if (!frame || now() - lastFrameAt < staleMs) return;
    frame = null;
    desired = false;
    endViewers();
  };
  const writeFrame = (res, jpeg) => {
    res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
    res.write(jpeg);
    res.write('\r\n');
  };
  const dropViewer = (viewer) => {
    viewers.delete(viewer);
    if (!viewer.destroyed) viewer.destroy();
  };
  // Un cliente que no lee hace que write() devuelva false y Node guarde cada cuadro
  // siguiente. Se salta ese cuadro; si el buffer ya pasó ~1 MB, se cierra la conexión.
  const pushFrame = (viewer, jpeg) => {
    if (viewer.destroyed || viewer.writableEnded) {
      viewers.delete(viewer);
      return;
    }
    if (viewer.writableLength > maxBufferedBytes) {
      dropViewer(viewer);
      return;
    }
    if (viewer.writableNeedDrain) return;
    writeFrame(viewer, jpeg);
    if (!viewer.destroyed && viewer.writableLength > maxBufferedBytes) dropViewer(viewer);
  };
  const setDesired = (on) => {
    desired = on;
    if (!on) {
      frame = null;
      endViewers();
    }
    log.log?.(`[print] en vivo ${on ? 'pedido' : 'cortado'}`);
  };

  router.expire = expire;
  router.viewerCount = () => viewers.size;
  router.bufferedBytes = () => {
    let total = 0;
    for (const viewer of viewers) total += viewer.writableLength;
    return total;
  };

  router.post('/api/agent/en-vivo', asAgent, express.json({ limit: '1kb' }), (req, res) => {
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'on debe ser boolean' });
    setDesired(req.body.on);
    res.json({ on: desired });
  });

  router.get('/api/agent/en-vivo', asAgent, (_req, res) => {
    expire();
    res.json({ on: desired });
  });

  router.put('/api/agent/en-vivo/frame', asAgent, express.raw({ type: 'image/jpeg', limit: '2mb' }), (req, res) => {
    expire();
    if (!desired) return res.status(409).json({ error: 'fuera de aire' });
    if (!Buffer.isBuffer(req.body) || req.body.length < 4 || req.body[0] !== 0xff || req.body[1] !== 0xd8) {
      return res.status(415).json({ error: 'se espera image/jpeg' });
    }
    frame = req.body;
    lastFrameAt = now();
    for (const viewer of viewers) pushFrame(viewer, frame);
    res.json({ ok: true });
  });

  router.get('/api/en-vivo/control', asOwner, (_req, res) => {
    expire();
    res.json({ on: desired, live: fresh() });
  });

  router.post('/api/en-vivo/control', asOwner, express.json({ limit: '1kb' }), (req, res) => {
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'on debe ser boolean' });
    setDesired(req.body.on);
    res.json({ on: desired, live: fresh() });
  });

  router.get('/api/en-vivo', (_req, res) => {
    expire();
    res.set('Cache-Control', 'no-store');
    res.json({ live: fresh() });
  });

  router.get('/api/en-vivo/frame', (req, res) => {
    expire();
    if (!fresh()) return res.status(404).json({ error: 'fuera de aire' });
    res.set('Cache-Control', 'no-store').type('image/jpeg').send(frame);
  });

  router.get('/api/en-vivo/stream', (req, res) => {
    expire();
    if (!fresh()) return res.status(404).json({ error: 'fuera de aire' });
    for (const viewer of viewers) {
      if (viewer.destroyed || viewer.writableEnded) viewers.delete(viewer);
    }
    if (viewers.size >= maxViewers) return res.status(503).json({ error: 'demasiados espectadores' });
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
      'Cache-Control': 'no-store, no-transform',
      'Connection': 'close',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    viewers.add(res);
    const detach = () => viewers.delete(res);
    req.on('close', detach);
    res.on('error', detach);
    pushFrame(res, frame);
  });

  router.get('/en-vivo/control', (_req, res) => {
    res.set('Cache-Control', 'no-store').type('html').send(CONTROL_PAGE);
  });

  router.get('/en-vivo', (_req, res) => {
    res.set('Cache-Control', 'no-store').type('html').send(PUBLIC_PAGE);
  });

  return router;
}

const PUBLIC_PAGE = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>En vivo · Prototipa Lab</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700;800&family=Work+Sans:wght@400;500;600;700;800&display=swap">
<style>
  :root { --ink: #3B1A0E; --muted: #7A5444; --line: #F0DCC4; --bg: #FBF8F1; --card: #FDEFD9; --accent: #C85F14; --primary: #F77F2E; --deep: #3B1A0E; --on-deep: #FBF8F1; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--ink); font: 16px/1.5 'Work Sans', ui-sans-serif, system-ui, sans-serif; }
  h1 { font-family: 'Space Grotesk', ui-sans-serif, system-ui, sans-serif; }
  main { max-width: 64rem; margin: 0 auto; padding: 1.5rem 1.25rem 3rem; display: grid; gap: 1.25rem; }
  @media (min-width: 52rem) {
    main { grid-template-columns: 18rem minmax(0, 1fr); align-items: start; }
    .stage { grid-column: 2; grid-row: 1; }
    .services { grid-column: 1; grid-row: 1 / span 2; align-self: stretch; }
    main .stage { min-height: min(68vh, 36rem); }
    .after { grid-column: 2; }
    main { padding-bottom: 1.5rem; }
  }
  h1 { font-size: 1.6rem; line-height: 1.2; margin: 0 0 .35rem; }
  p { margin: 0 0 .75rem; }
  .brand { color: var(--accent); font-weight: 700; letter-spacing: .04em; text-transform: uppercase; font-size: .8rem; margin: 0 0 .4rem; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 1rem; }
  .stage { background: var(--deep); border-radius: 14px; min-height: 16rem; display: grid; place-items: center; overflow: hidden; }
  img { width: 100%; height: auto; display: block; }
  #off-air { color: var(--on-deep); margin: 0; padding: 2rem 1rem; text-align: center; }
  a { color: var(--accent); font-weight: 600; }
  .muted { color: var(--muted); }
</style>
</head>
<body>
<main>
  <section class="services card">
    <p class="brand">Prototipa Lab</p>
    <h1>En vivo</h1>
    <p>Llaveros, placas y portatarjetas impresos en 3D.</p>
    <p class="muted">Pide la tuya y págala con CoDi. Sale cuando el pago queda confirmado.</p>
  </section>
  <div class="stage" id="stage">
    <p id="off-air">Fuera de aire</p>
    <img id="picture" alt="Cámara de la impresora" hidden>
  </div>
  <p class="after muted">Llavero, placa o portatarjetas. <a href="/pedido">Pedir una pieza</a> · <a href="https://wa.me/525647066299?text=Hola%20Prototipa%20Lab%2C%20quiero%20ver%20el%20cat%C3%A1logo%20de%20impresi%C3%B3n%203D" target="_blank" rel="noopener">Escribir por WhatsApp</a></p>
</main>
<script>
  const picture = document.getElementById('picture');
  const offAir = document.getElementById('off-air');
  let live = false;
  let painting = false;
  const drop = () => {
    live = false;
    if (picture.getAttribute('src')) picture.removeAttribute('src');
    picture.hidden = true;
    offAir.hidden = false;
  };
  async function status() {
    try {
      const response = await fetch('/api/en-vivo', { cache: 'no-store' });
      const body = await response.json();
      if (!response.ok || !body.live) drop();
      else live = true;
    } catch {
      drop();
    }
  }
  async function paint() {
    if (!live || painting) return;
    painting = true;
    try {
      const response = await fetch('/api/en-vivo/frame?t=' + Date.now(), { cache: 'no-store' });
      if (!response.ok) {
        drop();
        return;
      }
      const blob = await response.blob();
      const next = URL.createObjectURL(blob);
      const previous = picture.src;
      picture.src = next;
      if (previous.startsWith('blob:')) URL.revokeObjectURL(previous);
      picture.hidden = false;
      offAir.hidden = true;
    } catch {
      drop();
    } finally {
      painting = false;
    }
  }
  (async function loop() {
    await status();
    setTimeout(loop, 2000);
  })();
  setInterval(paint, 200);
</script>
</body>
</html>`;

const CONTROL_PAGE = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Control de en vivo</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0 auto; max-width: 28rem; padding: 1rem; }
  [hidden] { display: none !important; }
  button { width: 100%; padding: 1rem; font-size: 1.1rem; }
</style>
</head>
<body>
<h1>Cámara en vivo</h1>
<p id="status">Cargando…</p>
<p><button id="toggle" type="button" hidden>Poner en vivo</button></p>
<script>
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash && !hash.startsWith('t=')) {
    localStorage.setItem('llaveCama', hash);
    history.replaceState(null, '', location.pathname);
  }
  const status = document.getElementById('status');
  const toggle = document.getElementById('toggle');
  let on = false;
  const api = (path, options = {}) => fetch(path, {
    ...options,
    headers: { Authorization: 'Bearer ' + localStorage.getItem('llaveCama'), 'Content-Type': 'application/json' },
  });
  async function refresh() {
    const response = await api('/api/en-vivo/control');
    if (!response.ok) {
      status.textContent = response.status === 401
        ? 'Llave inválida: abre la liga con #tu-llave.'
        : 'El servidor respondió ' + response.status;
      toggle.hidden = true;
      return;
    }
    const body = await response.json();
    on = body.on;
    toggle.hidden = false;
    toggle.textContent = on ? 'Cortar' : 'Poner en vivo';
    status.textContent = body.live
      ? 'Al aire. Quien entre a la página pública está viendo la cámara.'
      : on
        ? 'Pediste en vivo; el agente todavía no manda imagen.'
        : 'Fuera de aire.';
  }
  toggle.onclick = async () => {
    toggle.disabled = true;
    await api('/api/en-vivo/control', { method: 'POST', body: JSON.stringify({ on: !on }) }).catch(() => {});
    toggle.disabled = false;
    await refresh();
  };
  (async function loop() {
    try { await refresh(); } catch { status.textContent = 'Sin conexión.'; }
    setTimeout(loop, 2000);
  })();
</script>
</body>
</html>`;
