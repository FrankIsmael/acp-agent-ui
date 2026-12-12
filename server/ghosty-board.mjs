// Aviso al cliente en su conversación de WhatsApp Business (WABA) del tablero de Sales:
// POST /api/v2/agents/{id}/board/conversations/{ref}/reply con un `directive`. El agente de
// Ghosty retoma esa conversación y le escribe al cliente por el mismo número.
// La API pide OAuth2 (scope agents:write): se canjea el refresh token, que rota en cada uso,
// y el nuevo se guarda en la base para sobrevivir reinicios.

const DIRECTIVE_MAX = 1000;
const REFRESH_KEY = 'ghosty_oauth_refresh_token';

/** Indicación para el agente: que mande el aviso tal cual, sin inventar nada. Cabe en 1000 caracteres. */
export function directiveFor(text) {
  const head = 'Avísale al cliente en esta conversación, con tus palabras pero sin cambiar datos ni agregar nada: «';
  const tail = '»';
  const room = DIRECTIVE_MAX - head.length - tail.length;
  const body = text.length > room ? `${text.slice(0, room - 1)}…` : text;
  return `${head}${body}${tail}`;
}

/**
 * Access tokens de Ghosty a partir del refresh token. Un solo canje a la vez: el refresh token
 * rota, así que dos canjes simultáneos dejarían a uno con un token ya gastado.
 */
export function ghostyOAuth({
  tokenUrl = 'https://www.ghosty.studio/oauth2/token',
  clientId,
  clientSecret,
  initialRefreshToken,
  store, // { get(key), set(key, value) }
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  let cached = null; // { token, expiresAt }
  let inFlight = null;

  const refresh = async () => {
    const refreshToken = store.get(REFRESH_KEY) || initialRefreshToken;
    if (!clientId || !refreshToken) throw new Error('faltan GHOSTY_OAUTH_CLIENT_ID o el refresh token para avisar en Ghosty');
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    if (clientSecret) form.set('client_secret', clientSecret);
    const response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.access_token) {
      throw new Error(`no se pudo renovar el token de Ghosty: ${response.status} ${data?.error ?? ''}`.trim());
    }
    // Se guarda el refresh token nuevo antes de usar el access token: el viejo ya no sirve.
    if (data.refresh_token) store.set(REFRESH_KEY, data.refresh_token);
    const ttlMs = (Number(data.expires_in) || 3600) * 1000;
    cached = { token: data.access_token, expiresAt: now() + ttlMs - 60_000 };
    return cached.token;
  };

  return {
    async accessToken({ force = false } = {}) {
      if (!force && cached && cached.expiresAt > now()) return cached.token;
      inFlight ??= refresh().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
    invalidate() {
      cached = null;
    },
  };
}

/**
 * Notificador con la misma firma que ghostyNotifier: ({ ghostyRef, text }) => Promise.
 * ghostyRef es la referencia de la conversación en el tablero (teléfono, sesión, folio o id de tarjeta).
 */
export function ghostyBoardNotifier({
  baseUrl = 'https://www.ghosty.studio',
  agentId,
  oauth,
  fetchImpl = fetch,
  timeoutMs = 120_000,
}) {
  return async ({ ghostyRef, text }) => {
    if (!agentId) throw new Error('falta GHOSTY_AGENT_ID para avisar en Ghosty');
    const url = `${baseUrl.replace(/\/$/, '')}/api/v2/agents/${encodeURIComponent(agentId)}/board/conversations/${encodeURIComponent(ghostyRef)}/reply`;
    const body = JSON.stringify({ directive: directiveFor(text) });
    const send = async (token) =>
      fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body,
        // La llamada espera a que termine el turno del agente.
        signal: AbortSignal.timeout(timeoutMs),
      });

    let response = await send(await oauth.accessToken());
    if (response.status === 401) {
      // Token vencido o revocado: se renueva y se reintenta una sola vez.
      oauth.invalidate();
      response = await send(await oauth.accessToken({ force: true }));
    }
    if (response.ok) return;
    const data = await response.json().catch(() => null);
    const code = data?.error ?? data?.code ?? '';
    if (response.status === 409) {
      throw new Error(`Ghosty no pudo retomar la conversación ${ghostyRef} (409 ${code || 'reply_failed'}): el agente no atiende ese número o la referencia no existe`);
    }
    throw new Error(`Ghosty respondió ${response.status} ${code}`.trim());
  };
}

/** Elige el notificador según GHOSTY_NOTIFY_MODE: 'board-reply' o, por omisión, partner/turns. */
export function notifierFromEnv({ env = process.env, store, partnerNotifier, fetchImpl = fetch } = {}) {
  if (env.GHOSTY_NOTIFY_MODE !== 'board-reply') return partnerNotifier();
  const baseUrl = env.GHOSTY_BASE_URL || 'https://www.ghosty.studio';
  const oauth = ghostyOAuth({
    tokenUrl: `${baseUrl.replace(/\/$/, '')}/oauth2/token`,
    clientId: env.GHOSTY_OAUTH_CLIENT_ID,
    clientSecret: env.GHOSTY_OAUTH_CLIENT_SECRET,
    initialRefreshToken: env.GHOSTY_OAUTH_REFRESH_TOKEN,
    store,
    fetchImpl,
  });
  return ghostyBoardNotifier({ baseUrl, agentId: env.GHOSTY_AGENT_ID, oauth, fetchImpl });
}
