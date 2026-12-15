import { setTimeout as delay } from 'node:timers/promises';

// La cámara no sigue a la cola. Sólo se abre si el servidor tiene pedido «en vivo»
// (la terminal con «en vivo» / «corte», o el botón de /en-vivo/control).

export async function watchLive({
  api,
  printer,
  signal,
  commands,
  log = console,
  everyMs = 1_000,
  sleep = (ms) => delay(ms, undefined, { signal }),
}) {
  let running = false;
  let generation = 0;
  let warned = false;
  const queued = [];
  const unsubscribe = commands?.onLive?.((command) => queued.push(command));

  const cameraOn = () => (typeof printer.liveOn === 'function' ? printer.liveOn() : running);

  const stop = () => {
    generation += 1;
    printer.stopLive?.();
    running = false;
  };

  const start = () => {
    if (typeof printer.startLive !== 'function') {
      if (!warned) log.warn('[agente] esta impresora no tiene cámara para en vivo');
      warned = true;
      return;
    }
    const gen = ++generation;
    let sending = false;
    let pending = null;
    printer.startLive({
      onFrame(jpeg) {
        if (gen !== generation) return;
        pending = jpeg;
        if (sending) return;
        sending = true;
        void (async () => {
          try {
            while (pending && gen === generation) {
              const frame = pending;
              pending = null;
              await api.liveFrame(frame);
            }
          } catch (error) {
            if (gen !== generation || warned) return;
            warned = true;
            log.warn(`[agente] no se pudo enviar el video: ${error.message}`);
          } finally {
            sending = false;
          }
        })();
      },
    });
    running = true;
    warned = false;
  };

  try {
    while (!signal?.aborted) {
      const command = queued.shift();
      if (command === 'en vivo' || command === 'corte') {
        try {
          await api.liveSet(command === 'en vivo');
        } catch (error) {
          log.warn(`[agente] no se pudo ${command}: ${error.message}`);
        }
      }
      let wanted = false;
      try {
        wanted = Boolean((await api.liveWanted())?.on);
      } catch (error) {
        if (!warned) log.warn(`[agente] sin señal de en vivo: ${error.message}`);
        warned = true;
        if (running || cameraOn()) {
          stop();
          log.log('[agente] corte');
        }
      }
      if (!signal?.aborted && wanted && !cameraOn()) {
        if (!running) log.log('[agente] en vivo');
        start();
      } else if (!wanted && (running || cameraOn())) {
        stop();
        log.log('[agente] corte');
      }
      try {
        await sleep(everyMs);
      } catch (error) {
        if (signal?.aborted) break;
        throw error;
      }
    }
  } finally {
    unsubscribe?.();
    if (running || cameraOn()) stop();
  }
}
