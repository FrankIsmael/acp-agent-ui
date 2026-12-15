import { runForever } from './agent.mjs';
import { createApi } from './api.mjs';
import { createConsole, firstConfirmation, remoteBed } from './bed.mjs';
import { watchLive } from './live.mjs';
import { BambuLanPrinter, parseAmsTray } from './bambu-lan.mjs';
import { fileModels, stubModels } from './models.mjs';
import { SimulatedPrinter } from './simulator.mjs';

// Todo viene de variables de entorno (ver docs/impresion-p2s.md); nada de esto va al repo.
const env = process.env;
const need = (name) => {
  if (!env[name]) {
    console.error(`Falta ${name}`);
    process.exit(1);
  }
  return env[name];
};

const api = createApi({ baseUrl: need('PRINT_SERVER_URL'), token: need('PRINT_AGENT_TOKEN') });
const simulated = (env.PRINTER || 'sim') === 'sim';
const amsTray = (() => {
  try {
    return parseAmsTray(env.PRINT_AMS_TRAY);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
})();
const printer = simulated
  ? new SimulatedPrinter({ ticks: Number(env.SIM_TICKS || 3) })
  : new BambuLanPrinter({ ip: need('BAMBU_IP'), serial: need('BAMBU_SERIAL'), accessCode: need('BAMBU_ACCESS_CODE'), demo: env.PRINT_DEMO === 'on', amsTray, frameEverySec: Number(env.PRINT_TIMELAPSE_EVERY_SEC ?? 2), cropBox: env.PRINT_TIMELAPSE_CROP || undefined });
const models = simulated ? stubModels() : fileModels({ dir: env.PRINT_MODELS_DIR || './models', buildCmd: env.PRINT_BUILD_CMD });

const stop = new AbortController();
process.on('SIGINT', () => stop.abort());
process.on('SIGTERM', () => stop.abort());
// Una terminal para todo el proceso: «libre», «en vivo» y «corte». Sin TTY (systemd) sólo queda el celular.
const commands = process.stdin.isTTY ? createConsole({ onSigint: () => stop.abort() }) : null;
// Con impresora real no se toma otro trabajo sin que alguien confirme que la cama está libre:
// desde la página /cama del servidor o, si hay terminal, escribiendo «libre».
const bedClear = async () => {
  console.log('[agente] esperando confirmación de cama libre');
  await firstConfirmation(
    [
      (signal) => remoteBed({ api, printer, signal }),
      ...(commands ? [(signal) => commands.waitLibre(signal)] : []),
    ],
    stop.signal,
  );
  console.log('[agente] cama libre confirmada');
};
console.log(`[agente] ${simulated ? 'SIMULADOR' : `P2S ${env.BAMBU_IP}`} → ${env.PRINT_SERVER_URL}`);
try {
  await Promise.all([
    runForever({
      api,
      printer,
      models,
      signal: stop.signal,
      bedClear: simulated ? undefined : bedClear,
      poll: Number(env.PRINT_POLL_SECONDS || 10) * 1000,
      statusEveryMs: simulated ? 1_000 : 5_000,
    }),
    // Aparte de la cola: un pedido en la cama no enciende la cámara.
    watchLive({ api, printer, signal: stop.signal, commands }),
  ]);
} finally {
  printer.stopLive?.();
  printer.close?.();
  commands?.close();
}
