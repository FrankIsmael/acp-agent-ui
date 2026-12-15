// Un ciclo del agente: toma un trabajo, lo imprime, sube foto/timelapse y reporta.
// Si algo falla, el trabajo se reporta 'error' con el motivo y NO se reintenta: reimprimir
// gasta filamento y un fallo repetido en bucle sería peor que avisar.

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runOnce({
  api,
  printer,
  models,
  log = console,
  sleep = defaultSleep,
  now = Date.now,
  statusEveryMs = 5_000,
  heartbeatMs = 30_000,
  printTimeoutMs = 45 * 60_000,
  maxStatusErrors = 3,
}) {
  const job = await api.next();
  if (!job) return null;
  log.log(`[agente] trabajo ${job.numRef}: ${job.pieza} ${job.iniciales}`);
  try {
    const model = await models.resolve(job);
    await printer.start({ job, model });
    await api.report(job.numRef, 'imprimiendo');
    const startedAt = now();
    let lastBeat = startedAt;
    let statusErrors = 0;
    for (;;) {
      let status;
      try {
        status = await printer.status();
        statusErrors = 0;
      } catch (error) {
        if (++statusErrors >= maxStatusErrors) throw new Error(`la impresora no responde: ${error.message}`);
      }
      if (status?.state === 'finished') break;
      if (status?.state === 'failed') throw new Error(status.reason || 'la impresora reportó un fallo');
      if (now() - startedAt > printTimeoutMs) throw new Error('la impresión excedió el tiempo máximo');
      if (now() - lastBeat >= heartbeatMs) {
        await api.report(job.numRef, 'imprimiendo');
        lastBeat = now();
      }
      await sleep(statusEveryMs);
    }
    await uploadMedia({ api, printer, job, log });
    await api.report(job.numRef, 'terminado');
    log.log(`[agente] trabajo ${job.numRef} reportado terminado`);
  } catch (error) {
    log.error(`[agente] trabajo ${job.numRef} en error: ${error.message}`);
    await api.report(job.numRef, 'error', error.message).catch((reportError) => {
      // Si el servidor no se entera, él mismo marca error cuando el agente deja de reportar.
      log.error(`[agente] no se pudo reportar el error de ${job.numRef}: ${reportError.message}`);
    });
  }
  return job;
}

// La foto y el timelapse son un extra: si no se pueden obtener o subir, el trabajo termina igual.
async function uploadMedia({ api, printer, job, log }) {
  for (const [kind, type, get] of [
    ['foto', 'image/jpeg', () => printer.photo?.()],
    ['timelapse', 'video/mp4', () => printer.timelapse?.()],
  ]) {
    try {
      const buffer = await get();
      if (!buffer?.length) {
        log.log(`[agente] ${kind} de ${job.numRef}: no hay archivo que subir`);
        continue;
      }
      await api.upload(job.numRef, kind, buffer, type);
      log.log(`[agente] ${kind} de ${job.numRef}: subido (${buffer.length} bytes)`);
    } catch (error) {
      log.warn(`[agente] ${kind} de ${job.numRef} no disponible: ${error.message}`);
    }
  }
}

export async function runForever({ poll = 10_000, sleep = defaultSleep, signal, log = console, ...deps }) {
  while (!signal?.aborted) {
    let job = null;
    try {
      job = await runOnce({ ...deps, sleep, log });
    } catch (error) {
      log.error(`[agente] no se pudo consultar la cola: ${error.message}`);
    }
    if (!job) await sleep(poll);
  }
}
