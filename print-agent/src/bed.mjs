import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

// Confirmación de «cama libre»: desde la terminal o desde el celular (página /cama del servidor).

/** Espera la palabra «libre»: un Enter suelto tecleado mientras imprimía no cuenta. */
export async function terminalBed({ signal, onSigint }) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', onSigint);
  try {
    let answer = '';
    while (answer.trim().toLowerCase() !== 'libre') {
      answer = await rl.question('[agente] retira la pieza cuando haya enfriado y escribe «libre» (o confirma en /cama): ', { signal });
    }
  } finally {
    rl.close();
  }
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
