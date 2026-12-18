// Cliente del cotizador que corre en el box (print-agent/bin/servidor-cotizar.mjs).
// Se entra igual que al agente de chat: ACP_CHAT_BOX_ID da la URL y ACP_CHAT_TOKEN autoriza.
// No usa INSTABOX_API_KEY: la petición al puerto publicado despierta el box si está en pausa.
import { randomUUID } from "node:crypto";

export function urlCotizador(env = process.env) {
  if (env.COTIZAR_URL) return env.COTIZAR_URL.replace(/\/$/, "");
  const id = env.ACP_CHAT_BOX_ID?.replace(/^m_/, "");
  return id ? `https://3200-${id}.instabox.tech` : null;
}

/** `archivo` es un Buffer; devuelve la cotización completa (costos incluidos, no mandarla al cliente). */
export async function pedirCotizacion(
  archivo,
  { tipo, altoCm, unColor, descripcion } = {},
  {
    env = process.env,
    fetchImpl = fetch,
    esperar = (ms) => new Promise((r) => setTimeout(r, ms)),
    intentos = 5,
    cadaMs = 5000,
    esperaMaxMs = 15 * 60_000,
    // El proxy de instabox corta las peticiones de más de 32 MB.
    porParte = 16 * 1024 * 1024,
  } = {},
) {
  const base = urlCotizador(env);
  if (!base || !env.ACP_CHAT_TOKEN) throw new Error("cotizador sin configurar: faltan ACP_CHAT_BOX_ID y ACP_CHAT_TOKEN");
  const query = new URLSearchParams({ tipo });
  if (altoCm) query.set("alto", String(altoCm));
  if (unColor) query.set("un_color", "1");
  if (descripcion) query.set("descripcion", descripcion);

  const enviar = async (ruta, body, method = "POST") => {
    for (let intento = 1; ; intento++) {
      const res = await fetchImpl(`${base}${ruta}`, {
        method,
        headers: { authorization: `Bearer ${env.ACP_CHAT_TOKEN}`, "content-type": "application/octet-stream" },
        body,
        signal: AbortSignal.timeout(2 * 60_000),
      });
      if (res.ok) return res.json();
      // 503: el box está despertando o el cotizador está ocupado.
      if (res.status !== 503 || intento >= intentos) {
        const { error } = await res.json().catch(() => ({}));
        throw new Error(`cotizador: ${res.status}${error ? ` ${error}` : ""}`);
      }
      await esperar(Math.min(Number(res.headers.get("retry-after")) || 5, 60) * 1000);
    }
  };

  if (archivo.length > porParte) {
    const subida = randomUUID();
    const partes = Math.ceil(archivo.length / porParte);
    for (let n = 0; n < partes; n++) {
      await enviar(`/parte?subida=${subida}&n=${n}`, archivo.subarray(n * porParte, (n + 1) * porParte));
    }
    query.set("subida", subida);
    query.set("partes", String(partes));
  }
  const { id } = await enviar(`/cotizar?${query}`, query.has("subida") ? undefined : archivo);

  // El laminado sigue en el box; preguntar cada poco, además, evita que se pause a medias.
  for (let esperado = 0; esperado <= esperaMaxMs; esperado += cadaMs) {
    await esperar(cadaMs);
    const trabajo = await enviar(`/cotizacion?id=${id}`, undefined, "GET");
    if (trabajo.estado === "lista") return trabajo.resultado;
    if (trabajo.estado === "error") throw new Error(`cotizador: ${trabajo.error}`);
  }
  throw new Error("cotizador: se agotó la espera");
}
