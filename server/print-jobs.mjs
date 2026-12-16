import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import express from 'express';
import { bearerOk, etiqueta } from './pey-orders.mjs';

// Cola de impresión para la Bambu Lab P2S. El servidor NO habla con la impresora: un agente
// en la red local (print-agent/) pregunta por el siguiente trabajo, lo imprime y reporta estados,
// la foto y el timelapse. El trabajo lo crea PeyDb.markPaid, sólo al pasar un pedido a 'paid'.

export const ESTADOS_AGENTE = ['imprimiendo', 'terminado', 'error'];
const MEDIA = {
  foto: { types: { 'image/jpeg': 'jpg', 'image/png': 'png' }, maxBytes: 8 * 1024 * 1024 },
  timelapse: { types: { 'video/mp4': 'mp4' }, maxBytes: 80 * 1024 * 1024 },
};
const MAX_MOTIVO = 300;

/** "mac-frank:token1,minipc:token2" → [{ name, token }]. Quitar un renglón revoca a ese agente. */
export function parseAgentTokens(raw) {
  return String(raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf(':');
      return at > 0 ? { name: entry.slice(0, at), token: entry.slice(at + 1) } : null;
    })
    .filter((agent) => agent?.token);
}

export function readyMessage(job, links = {}, { simulado = false } = {}) {
  const lines = [simulado ? `Tu ${etiqueta(job.pieza, job.iniciales)} está lista (impresión simulada, folio ${job.num_ref})` : `Tu ${etiqueta(job.pieza, job.iniciales)} está lista`];
  if (links.foto) lines.push(`Foto: ${links.foto}`);
  if (links.timelapse) lines.push(`Timelapse: ${links.timelapse}`);
  return lines.join('\n');
}

export function printingMessage(job, enVivoUrl) {
  const lines = [`Ya estamos imprimiendo tu ${etiqueta(job.pieza, job.iniciales)} (folio ${job.num_ref}). Te aviso cuando esté lista.`];
  if (enVivoUrl) lines.push(`Mira la impresora en vivo: ${enVivoUrl}`);
  return lines.join('\n');
}

export function errorMessage(job) {
  return `No pudimos imprimir tu ${etiqueta(job.pieza, job.iniciales)}: la impresora falló o no respondió. Tu pago está registrado (folio ${job.num_ref}) y lo revisamos; no se vuelve a intentar solo.`;
}

function publicJob(job) {
  return {
    numRef: job.num_ref,
    orderId: job.order_id,
    pieza: job.pieza,
    iniciales: job.iniciales,
    estado: job.estado,
    motivo: job.motivo ?? null,
    creado: job.created_at,
    iniciado: job.started_at ?? null,
    terminado: job.finished_at ?? null,
    foto: Boolean(job.foto_path),
    timelapse: Boolean(job.timelapse_path),
  };
}

/** Ligas públicas de la foto y el timelapse de un trabajo; sólo las de archivos ya subidos y con PUBLIC_URL. */
export function mediaLinks(publicUrl, job) {
  const link = (kind, path) => (publicUrl && path ? `${publicUrl.replace(/\/$/, '')}/api/print/media/${job.media_token}/${kind}` : undefined);
  return { foto: link('foto', job.foto_path), timelapse: link('timelapse', job.timelapse_path) };
}

/** Rutas de la cola: consulta por orden (PEDIDOS_TOKEN), rutas del agente (Bearer por agente) y medios. */
export function printRouter({
  db,
  notify,
  pedidosToken = process.env.PEDIDOS_TOKEN,
  agentTokens = parseAgentTokens(process.env.PRINT_AGENT_TOKENS),
  mediaDir = resolve(process.env.PRINT_MEDIA_DIR || '.data/print-media'),
  publicUrl = process.env.PUBLIC_URL,
  staleMs = Number(process.env.PRINT_STALE_SECONDS || 300) * 1000,
  // Nombres de agentes que no imprimen de verdad (el simulador interno): su aviso lo dice.
  simulatedAgents = [],
  log = console,
}) {
  const router = express.Router();

  const agentFor = (req) => {
    const header = req.get('authorization');
    return agentTokens.find((agent) => bearerOk(header, agent.token))?.name;
  };
  // Autentica al agente o responde 503 (sin tokens configurados) / 401.
  const asAgent = (req, res, next) => {
    if (!agentTokens.length) return res.status(503).json({ error: 'impresión no configurada' });
    const name = agentFor(req);
    if (!name) return res.status(401).json({ error: 'token inválido' });
    req.agent = name;
    next();
  };

  const tell = async (job, text, aviso = { tipo: job.estado, folio: job.num_ref, pieza: job.pieza }) => {
    try {
      await notify({ ghostyRef: job.ghosty_ref, text, aviso });
      db().markJobNotified(job.num_ref);
    } catch (error) {
      // El aviso no cambia el resultado del trabajo.
      log.error(`[print] trabajo ${job.num_ref} ${job.estado}, pero no se avisó al cliente: ${error.message}`);
    }
  };

  /** Devuelve a la cola lo tomado sin imprimir y manda a 'error' lo que dejó de reportar (aviso en segundo plano). */
  router.sweep = async () => {
    const failed = db().sweepJobs(staleMs);
    for (const job of failed) {
      log.warn(`[print] trabajo ${job.num_ref} sin reporte del agente: pasa a error`);
      void tell(job, errorMessage(job)); // tell atrapa sus errores; el poll del agente no espera el turno de Ghosty
    }
    return failed;
  };

  router.get('/api/print/jobs/:ref', async (req, res) => {
    if (!pedidosToken) return res.status(503).json({ error: 'consulta no configurada' });
    if (!bearerOk(req.get('authorization'), pedidosToken)) return res.status(401).json({ error: 'token inválido' });
    await router.sweep();
    const job = db().job(req.params.ref);
    if (!job) return res.status(404).json({ error: 'sin trabajo de impresión (el pedido no está pagado o no existe)' });
    res.json(publicJob(job));
  });

  router.post('/api/agent/jobs/next', asAgent, async (req, res) => {
    await router.sweep();
    const job = db().claimNextJob(req.agent);
    if (!job) return res.status(204).end();
    log.log?.(`[print] trabajo ${job.num_ref} tomado por el agente ${req.agent}`);
    res.json({ numRef: job.num_ref, pieza: job.pieza, iniciales: job.iniciales });
  });

  router.post('/api/agent/jobs/:numRef/estado', asAgent, express.json({ limit: '4kb' }), async (req, res) => {
    const estado = req.body?.estado;
    if (!ESTADOS_AGENTE.includes(estado)) return res.status(400).json({ error: `estado debe ser ${ESTADOS_AGENTE.join('|')}` });
    const motivo = estado === 'error' ? String(req.body?.motivo || 'sin motivo').slice(0, MAX_MOTIVO) : undefined;
    const previo = db().job(req.params.numRef)?.estado;
    const result = db().reportJob({ numRef: req.params.numRef, agent: req.agent, estado, motivo });
    if (!result.ok) {
      const status = { no_existe: 404, ajeno: 403, cerrado: 409 }[result.code];
      return res.status(status).json({ error: result.code });
    }
    if (estado === 'imprimiendo' && previo === 'en_cola') {
      // Sólo la primera vez: el reporte repetido de 'imprimiendo' (heartbeat) no vuelve a avisar.
      const { job } = result;
      log.log?.(`[print] trabajo ${job.num_ref} imprimiendo`);
      const enVivoUrl = publicUrl ? `${publicUrl.replace(/\/$/, '')}/en-vivo` : undefined;
      void notify({
        ghostyRef: job.ghosty_ref,
        text: printingMessage(job, enVivoUrl),
        aviso: { tipo: 'imprimiendo', folio: job.num_ref, pieza: job.pieza, ...(enVivoUrl ? { enVivoUrl } : {}) },
      }).catch((error) => log.error(`[print] trabajo ${job.num_ref} imprimiendo, pero no se avisó al cliente: ${error.message}`));
    }
    if (result.final) {
      const { job } = result;
      log.log?.(`[print] trabajo ${job.num_ref} ${estado}${motivo ? `: ${motivo}` : ''}`);
      const links = mediaLinks(publicUrl, job);
      const simulado = simulatedAgents.includes(req.agent);
      // En segundo plano: el agente de impresión no espera el turno del agente de Ghosty.
      void tell(
        job,
        estado === 'terminado' ? readyMessage(job, links, { simulado }) : errorMessage(job),
        {
          tipo: estado,
          folio: job.num_ref,
          pieza: job.pieza,
          simulado,
          ...(estado === 'terminado' && links.foto ? { fotoUrl: links.foto } : {}),
          ...(estado === 'terminado' && links.timelapse ? { timelapseUrl: links.timelapse } : {}),
        },
      );
    }
    res.json(publicJob(result.job));
  });

  router.put('/api/agent/jobs/:numRef/media/:kind', asAgent, express.raw({ type: '*/*', limit: '80mb' }), async (req, res) => {
    const spec = MEDIA[req.params.kind];
    if (!spec) return res.status(404).json({ error: 'kind debe ser foto|timelapse' });
    const job = db().job(req.params.numRef);
    if (!job || job.num_ref !== req.params.numRef) return res.status(404).json({ error: 'no_existe' });
    if (job.claimed_by !== req.agent) return res.status(403).json({ error: 'ajeno' });
    const type = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = spec.types[type];
    if (!ext) return res.status(415).json({ error: `content-type debe ser ${Object.keys(spec.types).join('|')}` });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!body.length || body.length > spec.maxBytes) return res.status(413).json({ error: 'tamaño inválido' });
    mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
    // El nombre sale del folio y el tipo, nunca de la petición.
    const path = resolve(mediaDir, `${job.num_ref}-${req.params.kind}.${ext}`);
    await writeFile(path, body, { mode: 0o600 });
    db().setJobMedia(job.num_ref, req.params.kind, path, type);
    res.json({ ok: true, bytes: body.length });
  });

  // Enlace que recibe el cliente: el token es aleatorio por trabajo, no el folio.
  router.get('/api/print/media/:token/:kind', (req, res) => {
    const job = db().jobByMediaToken(req.params.token);
    const path = req.params.kind === 'foto' ? job?.foto_path : req.params.kind === 'timelapse' ? job?.timelapse_path : undefined;
    if (!path) return res.status(404).json({ error: 'no disponible' });
    // La ruta sale de la base, no de la petición. `allow` porque por default vive en `.data/` y
    // sendFile responde 404 a toda ruta con una carpeta que empiece con punto.
    res.type(req.params.kind === 'foto' ? job.foto_type : 'video/mp4').sendFile(path, { dotfiles: 'allow' });
  });

  return router;
}
