import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

// Terminal del agente, una sola, todo el tiempo que corre: «libre» confirma la cama,
// «en vivo» empieza la transmisión y «corte» la termina. El readline no puede abrirse
// sólo durante la espera de la cama, porque esas dos órdenes llegan también mientras imprime.

export function createConsole({ input = process.stdin, output = process.stdout, onSigint } = {}) {
  const rl = createInterface({ input, output });
  if (onSigint) rl.on('SIGINT', onSigint);
  const libreWaiters = new Set();
  const liveListeners = new Set();
  rl.on('line', (raw) => {
    const command = raw.trim().toLowerCase();
    if (command === 'libre') {
      const waiting = [...libreWaiters];
      libreWaiters.clear();
      if (!waiting.length) output.write('[agente] no hay una cama esperando confirmación\n');
      for (const resolve of waiting) resolve();
    } else if (command === 'en vivo' || command === 'corte') {
      for (const listener of liveListeners) listener(command);
    } else if (command) {
      output.write('[agente] escribe «libre», «en vivo» o «corte»\n');
    }
  });
  return {
    waitLibre(signal) {
      output.write('[agente] retira la pieza cuando haya enfriado y escribe «libre» (o confirma en /cama): ');
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        const finish = () => {
          libreWaiters.delete(finish);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          libreWaiters.delete(finish);
          reject(signal.reason);
        };
        libreWaiters.add(finish);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    onLive(listener) {
      liveListeners.add(listener);
      return () => liveListeners.delete(listener);
    },
    close() {
      rl.close();
    },
  };
}

/** Abre una ronda en el servidor, le sube fotos de la cama y espera a que el dueño la confirme. */
export async function remoteBed({ api, printer, log = console, signal, everyMs = 5_000, photoEveryMs = 15_000, now = Date.now, sleep = (ms) => delay(ms, undefined, { signal }) }) {
  const ronda = randomUUID();
  let lastPhoto = -Infinity;
  let warned = false;
  for (;;) {
    signal?.throwIfAborted();
    try {
      if ((await api.bed(ronda)).libre) return;
      if (now() - lastPhoto >= photoEveryMs) {
        lastPhoto = now();
        const photo = await printer.photo?.();
        if (photo?.length) await api.bedPhoto(ronda, photo);
      }
      warned = false;
    } catch (error) {
      // Sin servidor o sin PRINT_OWNER_KEY: se sigue intentando, sin imprimir.
      if (!warned) log.warn(`[agente] confirmación desde el celular no disponible: ${error.message}`);
      warned = true;
    }
    await sleep(everyMs);
  }
}

/** La primera confirmación que llegue vale y cancela la otra. */
export async function firstConfirmation(waiters, signal) {
  const done = new AbortController();
  const both = signal ? AbortSignal.any([signal, done.signal]) : done.signal;
  try {
    await Promise.any(waiters.map((wait) => wait(both)));
  } finally {
    done.abort();
  }
}
