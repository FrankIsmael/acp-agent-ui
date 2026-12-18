/**
 * Servidor Express — SSR de React Router en producción.
 *
 *   npm run build && node server.js
 *
 * En desarrollo no se usa: `npm run dev` levanta Vite con su propio middleware.
 */
import { createRequestHandler } from '@react-router/express';
import compression from 'compression';
import express from 'express';
import morgan from 'morgan';
import { cotizacionesRouter } from './server/cotizaciones.mjs';
import { peyDb } from './server/pey-db.mjs';
import { bedRouter } from './server/print-bed.mjs';
import { liveRouter } from './server/print-live.mjs';
import { parseAgentTokens, printRouter } from './server/print-jobs.mjs';
import { simulatorAgent, simulatorEnabled, startSimulator } from './server/print-sim.mjs';
import { notifierFromEnv } from './server/ghosty-hook.mjs';
import { peyClient, peyRouter } from './server/pey-orders.mjs';
import { pedidosMcpRouter } from './server/pedidos-mcp.mjs';

const PORT = Number(process.env.PORT ?? 3000);
const app = express();

app.use(compression({
  filter(req, res) {
    // Un MJPEG se rompe si el proxy o compression se quedan el cuerpo hasta el final.
    const url = req.originalUrl || req.url || '';
    if (url.startsWith('/api/en-vivo/stream')) return false;
    return compression.filter(req, res);
  },
}));
app.disable('x-powered-by');
// En producción la app va detrás de Caddy (TLS terminado ahí). Sin esto Express cree que
// habla http y `request.url` sale con el esquema equivocado: la comprobación de mismo
// origen rechazaba el POST del propio navegador con 403.
// Never trust arbitrary forwarding headers for demo limits. List only actual proxy
// IPs/CIDRs; with no configuration, use the TCP peer (safe for direct hosting).
const demoProxies = (process.env.DEMO_TRUSTED_PROXIES ?? '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
app.set(
  'trust proxy',
  process.env.DEMO === 'true'
    ? demoProxies.length
      ? demoProxies
      : false
    : true,
);
app.use((request, _response, next) => {
  // Always replace a visitor-supplied value before React Router sees the request.
  request.headers['x-demo-client-ip'] =
    request.ip ?? request.socket.remoteAddress ?? '';
  next();
});

// Quién puede meter la app en un iframe. Sin la variable sólo la propia app; con
// DEMO abierto, cualquiera podría incrustarla y gastar el presupuesto.
const frameAncestors = [
  "'self'",
  ...(process.env.EMBED_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean),
];
app.use((_request, response, next) => {
  response.setHeader(
    'Content-Security-Policy',
    `frame-ancestors ${frameAncestors.join(' ')}`,
  );
  next();
});

app.use(
  '/assets',
  express.static('build/client/assets', { immutable: true, maxAge: '1y' }),
);
app.use(express.static('build/client', { maxAge: '1h' }));
// Liveness for deploy/oracle/deploy.sh. Answered before the app so it never
// creates a demo guest or spends the per-IP limits, and before morgan so it
// stays out of the request log.
app.get('/healthz', (_request, response) => {
  response.type('text/plain').send('ok');
});
app.use(morgan('tiny'));

// Aviso al cliente en su chat de WhatsApp: llama al «aviso de entrada» de Ghosty (GHOSTY_INBOUND_HOOK_URL,
// docs/avisos-whatsapp.md). Sin la liga el aviso falla en el log y el pedido sigue igual.
const notify = notifierFromEnv();

// Cobro CoDi con Pey (POST /api/pedidos y el webhook firmado). Sin PEY_API_KEY ni
// PEDIDOS_TOKEN los pedidos responden 503; sin PEY_WEBHOOK_SECRET el webhook, 401.
app.use(
  peyRouter({
    db: peyDb,
    pey: process.env.PEY_API_KEY
      ? peyClient({ apiKey: process.env.PEY_API_KEY })
      : null,
    notify,
  }),
);

// Servidor MCP de pedidos (POST /mcp) para el agente de Ghosty en WhatsApp: listar_catalogo,
// cotizar, crear_pedido, estado_pedido y solicitar_cotizacion. Pide Bearer MCP_TOKEN; sin él responde 503. Ver docs/mcp-pedidos.md.
app.use(
  pedidosMcpRouter({
    db: peyDb,
    pey: process.env.PEY_API_KEY
      ? peyClient({ apiKey: process.env.PEY_API_KEY })
      : null,
    notify,
  }),
);
// Cotizaciones a la medida (página /cotizaciones, con PRINT_OWNER_KEY); lamina el box (server/cotizador.mjs).
app.use(cotizacionesRouter({ db: peyDb, notify }));

// Cola de impresión (la P2S la atiende un agente local que consulta estas rutas; ver docs/impresion-p2s.md).
// Con PRINT_SIMULATOR=on corre además un simulador interno con un token aleatorio en memoria.
// Apagado (default), sin PRINT_AGENT_TOKENS los trabajos se quedan en_cola esperando al agente real.
const simAgent = simulatorEnabled() ? simulatorAgent() : null;
const print = printRouter({
  db: peyDb,
  notify,
  agentTokens: [...parseAgentTokens(process.env.PRINT_AGENT_TOKENS), ...(simAgent ? [simAgent] : [])],
  simulatedAgents: simAgent ? [simAgent.name] : [],
});
app.use(print);
// «Cama libre» desde el celular (página /cama, con PRINT_OWNER_KEY).
app.use(bedRouter({ agentTokens: parseAgentTokens(process.env.PRINT_AGENT_TOKENS), notify }));
const live = liveRouter({ agentTokens: parseAgentTokens(process.env.PRINT_AGENT_TOKENS) });
app.use(live);
setInterval(() => live.expire(), 1_000).unref();
setInterval(() => void print.sweep(), 60_000).unref();

// Express 5 ya no acepta "*" como ruta (path-to-regexp 8 exige nombre en el
// comodín); `use` sin ruta atrapa todo lo que no fue estático, que es lo mismo.
app.use(
  createRequestHandler({
    build: () => import('./build/server/index.js'),
  }),
);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[web3] http://localhost:${PORT}`);
  if (simAgent) startSimulator({ baseUrl: `http://127.0.0.1:${PORT}`, token: simAgent.token });
  // Load the app now instead of on the first request: channels that connect by themselves
  // (Slack) should be up before anyone opens the page.
  if (process.env.SLACK_BOT_TOKEN) void import('./build/server/index.js');
});
