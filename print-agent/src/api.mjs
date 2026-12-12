// Cliente del servidor de la cola. El agente siempre inicia la conexión hacia el servidor (HTTPS).
export function createApi({ baseUrl, token, fetchImpl = fetch }) {
  const base = String(baseUrl).replace(/\/$/, '');
  const call = async (method, path, { json, body, type } = {}) => {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(json ? { 'Content-Type': 'application/json' } : {}),
        ...(type ? { 'Content-Type': type } : {}),
      },
      body: json ? JSON.stringify(json) : body,
      signal: AbortSignal.timeout(60_000),
    });
    if (response.status === 204) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${data.error ?? ''}`.trim());
    return data;
  };
  return {
    /** Siguiente trabajo { numRef, pieza, iniciales } o null si no hay. */
    next: () => call('POST', '/api/agent/jobs/next'),
    report: (numRef, estado, motivo) => call('POST', `/api/agent/jobs/${numRef}/estado`, { json: { estado, ...(motivo ? { motivo } : {}) } }),
    upload: (numRef, kind, buffer, type) => call('PUT', `/api/agent/jobs/${numRef}/media/${kind}`, { body: buffer, type }),
  };
}
