import { isWebRef } from './pey-orders.mjs';

// Aviso al cliente en su MISMA conversación de WhatsApp: el servidor llama a un «aviso de entrada»
// de Ghosty (Agente → Avanzado → Avisos de entrada) y el agente le escribe siguiendo la instrucción
// del aviso. La liga trae la llave: es un secreto (GHOSTY_INBOUND_HOOK_URL), nunca va al repo ni a logs.

const TIMEOUT_MS = 15_000;
const RETRY_DELAYS_MS = [1_000, 4_000];
// Estado del trabajo en el servidor → status del aviso.
const STATUS = { pagado: 'paid', imprimiendo: 'imprimiendo', terminado: 'terminado', error: 'error' };

/** Cuerpo del aviso: referencia, estado, folio, ligas y, en cotizaciones, precio y medidas (nunca costos); sin teléfono ni iniciales. */
export function hookBody({ ghostyRef, aviso }) {
  const { tipo, folio, fotoUrl, timelapseUrl, confirmUrl, enVivoUrl, simulado, resumen, precio, altoCm, colores, vigenciaDias } = aviso ?? {};
  return {
    ghostyRef,
    status: STATUS[tipo] ?? tipo,
    numRef: folio,
    ...(fotoUrl ? { photoUrl: fotoUrl } : {}),
    ...(timelapseUrl ? { trackingUrl: timelapseUrl } : {}),
    ...(confirmUrl ? { confirmUrl } : {}),
    ...(enVivoUrl ? { enVivoUrl } : {}),
    ...(simulado ? { simulado: true } : {}),
    // Cotizaciones: `resumen` va en el aviso al dueño; lo demás, en la respuesta al cliente.
    ...(resumen ? { resumen } : {}),
    ...(precio ? { precio, moneda: 'MXN', altoCm, colores, vigenciaDias } : {}),
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Notificador: POST a la liga con Idempotency-Key «<folio>-<status>». 2xx (el aviso responde 202) es
 * éxito. Un fallo de red, 429 o 5xx se reintenta con la MISMA llave (no sale dos veces); otro 4xx
 * no se reintenta. Los pedidos de la página (`web:`) no tienen chat: no se llama. Nunca escribe la liga.
 */
export function inboundHookNotifier({ url, fetchImpl = fetch, log = console, retryDelaysMs = RETRY_DELAYS_MS, timeoutMs = TIMEOUT_MS } = {}) {
  return async ({ ghostyRef, aviso }) => {
    if (typeof ghostyRef !== 'string' || !ghostyRef) throw new Error('aviso sin ghostyRef: no hay a quién escribirle');
    if (isWebRef(ghostyRef)) return;
    if (!url) throw new Error('falta GHOSTY_INBOUND_HOOK_URL para avisar en WhatsApp');
    const body = hookBody({ ghostyRef, aviso });
    if (!body.numRef || !body.status) throw new Error('aviso sin folio o estado');
    // El precio entra en la llave: reintentar una cotización con otro precio es otro aviso.
    const key = [body.numRef, body.status, body.precio].filter(Boolean).join('-');
    const send = () =>
      fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    for (let attempt = 0; ; attempt++) {
      let status;
      try {
        status = (await send()).status;
      } catch (error) {
        // Sólo el tipo de fallo: el mensaje del fetch de Node puede traer la URL con la llave.
        status = `red ${error?.cause?.code ?? error?.name ?? 'error'}`;
      }
      if (typeof status === 'number' && status >= 200 && status < 300) return;
      const retryable = typeof status === 'string' || status === 429 || status >= 500;
      if (!retryable || attempt >= retryDelaysMs.length) {
        const error = new Error(`el aviso de entrada de Ghosty respondió ${status} (folio ${body.numRef}, ${body.status})`);
        log.warn?.(`[ghosty] ${error.message}`);
        throw error;
      }
      await wait(retryDelaysMs[attempt]);
    }
  };
}

/** GHOSTY_INBOUND_HOOK_URL = la liga del aviso. Sin ella el aviso falla con un mensaje claro y el pedido sigue. */
export function notifierFromEnv({ env = process.env, fetchImpl = fetch, log = console, ...options } = {}) {
  return inboundHookNotifier({ url: env.GHOSTY_INBOUND_HOOK_URL, fetchImpl, log, ...options });
}
