import { ghostyNotifier } from './pey-orders.mjs';

// Aviso al cliente en su MISMA conversación de WhatsApp Business: le pide al agente de Ghosty que
// conteste (POST /api/v2/agents/{id}/board/conversations/{ref}/reply) con una instrucción (directive).
// Autentica con OAuth2: el refresh token rota en cada uso y el nuevo se guarda en la base.

const GHOSTY_URL = 'https://www.ghosty.studio';
export const MAX_DIRECTIVE = 1000;
// Margen para no usar un access token a punto de caducar.
const EXPIRY_MARGIN_MS = 60_000;
// El reply espera al turno del agente: puede tardar.
const REPLY_TIMEOUT_MS = 120_000;

/**
 * Access token de Ghosty a partir del refresh token. Guarda el access token en memoria hasta que
 * caduca y persiste el refresh token rotado con `store.set` antes de usar el access token.
 * Un solo refresco a la vez: dos refrescos con el mismo refresh token revocarían la familia.
 */
export function ghostyOAuth({ clientId, clientSecret, baseUrl = GHOSTY_URL, store, fetchImpl = fetch, now = () => Date.now() }) {
  let cached = null;
  let inflight = null;

  async function refresh() {
    if (!clientId) throw new Error('falta GHOSTY_OAUTH_CLIENT_ID para avisar en WhatsApp');
    const refreshToken = await store.get();
    if (!refreshToken) throw new Error('falta el refresh token de Ghosty (GHOSTY_OAUTH_REFRESH_TOKEN)');
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    if (clientSecret) form.set('client_secret', clientSecret);
    const response = await fetchImpl(`${baseUrl}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => ({}));
    // Sólo el código de error: la respuesta nunca se escribe al log (trae tokens).
    if (!response.ok) throw new Error(`Ghosty /oauth2/token respondió ${response.status} ${data?.error ?? ''}`.trim());
    if (!data?.access_token) throw new Error('Ghosty /oauth2/token no devolvió access_token');
    if (data.refresh_token) await store.set(data.refresh_token);
    const ttlMs = (Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600) * 1000;
    cached = { token: data.access_token, expiresAt: now() + ttlMs - EXPIRY_MARGIN_MS };
    return cached.token;
  }

  return {
    /** El access token vigente; `force` descarta el de memoria (tras un 401). */
    async accessToken({ force = false } = {}) {
      if (!force && cached && now() < cached.expiresAt) return cached.token;
      cached = null;
      inflight ??= refresh().finally(() => (inflight = null));
      return inflight;
    },
  };
}

/**
 * Instrucción para el agente: sólo folio, pieza y la liga de seguimiento (nunca iniciales,
 * teléfono ni nombre). Máximo 1000 caracteres.
 */
export function directiveFor(aviso) {
  const { tipo, folio, pieza, ligas = [], simulado = false } = aviso ?? {};
  const datos = [folio ? `folio ${folio}` : null, pieza ? `pieza: ${pieza}` : null].filter(Boolean).join(', ');
  let text;
  if (tipo === 'pagado') {
    text = `Avísale al cliente, breve y amable, que su pago quedó confirmado y su pedido entra a la cola de impresión (${datos}).`;
  } else if (tipo === 'terminado') {
    text = `Avísale al cliente, breve y amable, que su pieza ya está lista${simulado ? ' (impresión simulada)' : ''} (${datos}).`;
  } else if (tipo === 'error') {
    text = `Avísale al cliente con empatía que no pudimos imprimir su pieza: la impresora falló o no respondió. Su pago está registrado y lo revisamos; no se vuelve a intentar solo (${datos}).`;
  } else {
    text = `Avísale al cliente el estado de su pedido (${datos}).`;
  }
  const links = ligas.filter((liga) => typeof liga === 'string' && /^https?:\/\//.test(liga));
  if (links.length) text += ` Comparte esta liga de seguimiento: ${links.join(' ')}`;
  return text.slice(0, MAX_DIRECTIVE);
}

/**
 * Notificador 'board-reply'. ref = ghostyRef del pedido (teléfono o id de tarjeta), codificado en
 * la URL. 401 → refresca y reintenta una sola vez; 409 reply_failed → error con la causa.
 */
/**
 * ¿El ref es «.» o «..»? encodeURIComponent no escapa los puntos y fetch resolvería ese
 * segmento: el POST acabaría en otra ruta de Ghosty. (Un «%2e» literal sí viaja bien: se
 * codifica a %252e.) No identifican ninguna conversación, así que se rechazan.
 */
export function isDotSegment(ref) {
  return ref === '.' || ref === '..';
}

export function boardReplyNotifier({ agentId, auth, baseUrl = GHOSTY_URL, fetchImpl = fetch, log = console }) {
  return async ({ ghostyRef, aviso }) => {
    if (!agentId) throw new Error('falta GHOSTY_AGENT_ID para avisar en WhatsApp');
    if (typeof ghostyRef !== 'string' || !ghostyRef || isDotSegment(ghostyRef)) {
      throw new Error(`referencia de conversación inválida para avisar en WhatsApp: ${JSON.stringify(ghostyRef)}`);
    }
    const url = `${baseUrl}/api/v2/agents/${encodeURIComponent(agentId)}/board/conversations/${encodeURIComponent(ghostyRef)}/reply`;
    const body = JSON.stringify({ directive: directiveFor(aviso) });
    const send = async (force) =>
      fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${await auth.accessToken({ force })}` },
        body,
        signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
      });
    let response = await send(false);
    if (response.status === 401) response = await send(true);
    if (response.ok) return;
    const data = await response.json().catch(() => ({}));
    const code = data?.error ?? '';
    if (response.status === 409) {
      const causa = data?.message || data?.reason || 'no es WhatsApp Business, el número no tiene agente o lo contesta otro, o ya hay una respuesta en camino';
      const error = new Error(`Ghosty no contestó en WhatsApp (409 ${code || 'reply_failed'}): ${causa}`);
      log.warn?.(`[ghosty] aviso del folio ${aviso?.folio ?? '?'} sin entregar: ${error.message}`);
      throw error;
    }
    throw new Error(`Ghosty respondió ${response.status}${code ? ` ${code}` : ''}`);
  };
}

/** GHOSTY_NOTIFY_MODE=board-reply usa el reply del tablero; sin él, el turno de partner de siempre. */
export function notifierFromEnv({ env = process.env, db, fetchImpl = fetch, log = console } = {}) {
  if (env.GHOSTY_NOTIFY_MODE !== 'board-reply') return ghostyNotifier({ fetchImpl });
  const baseUrl = (env.GHOSTY_API_URL || GHOSTY_URL).replace(/\/$/, '');
  const auth = ghostyOAuth({
    clientId: env.GHOSTY_OAUTH_CLIENT_ID,
    clientSecret: env.GHOSTY_OAUTH_CLIENT_SECRET,
    baseUrl,
    fetchImpl,
    // La base manda: el de env sólo siembra el primero (después ya está rotado).
    store: {
      get: () => db().ghostyRefreshToken() ?? env.GHOSTY_OAUTH_REFRESH_TOKEN,
      set: (token) => db().saveGhostyRefreshToken(token),
    },
  });
  return boardReplyNotifier({ agentId: env.GHOSTY_AGENT_ID, auth, baseUrl, fetchImpl, log });
}
