import { randomBytes } from 'node:crypto';

// Simulador de impresión DENTRO del servidor, para probar el flujo pago → impresión sin la P2S
// ni un agente externo. Usa las mismas rutas que el agente real (/api/agent/jobs/...), contra
// el propio servidor, con un token aleatorio que vive sólo en memoria.
//
// Se enciende solo cuando NO hay PRINT_AGENT_TOKENS (no hay agente real configurado) y
// PRINT_SIMULATOR no es "off". En cuanto se configura un agente real, el simulador se apaga.
// El aviso al cliente dice «impresión simulada» para que nadie lo confunda con una pieza real.

export const SIM_AGENT = 'simulador-interno';

export function simulatorEnabled(env = process.env) {
  const mode = String(env.PRINT_SIMULATOR ?? '').trim().toLowerCase();
  if (mode === 'off') return false;
  if (mode === 'on') return true;
  return !String(env.PRINT_AGENT_TOKENS ?? '').trim();
}

/** { name, token } con un token nuevo por arranque; nunca se escribe en disco ni en el log. */
export function simulatorAgent() {
  return { name: SIM_AGENT, token: randomBytes(32).toString('hex') };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Un ciclo: toma el siguiente trabajo, «imprime» printMs y lo da por terminado. Devuelve el numRef o null. */
export async function simulateOnce({ baseUrl, token, printMs = 5_000, sleep = defaultSleep, fetchImpl = fetch, log = console }) {
  const call = async (path, body) => {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 204) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${path}: ${response.status} ${data.error ?? ''}`.trim());
    return data;
  };
  const job = await call('/api/agent/jobs/next');
  if (!job) return null;
  log.log?.(`[print] simulador interno: imprimiendo ${job.pieza} ${job.iniciales} (folio ${job.numRef})`);
  await call(`/api/agent/jobs/${encodeURIComponent(job.numRef)}/estado`, { estado: 'imprimiendo' });
  await sleep(printMs);
  await call(`/api/agent/jobs/${encodeURIComponent(job.numRef)}/estado`, { estado: 'terminado' });
  return job.numRef;
}

/** Corre el simulador cada everyMs hasta que se aborte la señal. */
export function startSimulator({ baseUrl, token, everyMs = 5_000, printMs = 5_000, log = console, signal }) {
  log.log?.('[print] SIMULADOR interno activo (sin PRINT_AGENT_TOKENS): los pedidos pagados se «imprimen» en simulado');
  const loop = async () => {
    while (!signal?.aborted) {
      let numRef = null;
      try {
        numRef = await simulateOnce({ baseUrl, token, printMs, log });
      } catch (error) {
        log.error(`[print] simulador interno: ${error.message}`);
      }
      if (!numRef) await defaultSleep(everyMs);
    }
  };
  void loop();
}
