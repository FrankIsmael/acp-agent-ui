#!/usr/bin/env node
// Prueba directa de la P2S, sin servidor ni cola: sube un .3mf ya laminado, lo imprime y registra el avance.
//   node --env-file=$HOME/.print-agent.env bin/imprimir.mjs models/llavero-PEL-demo.3mf
// Lee BAMBU_IP, BAMBU_SERIAL, BAMBU_ACCESS_CODE y, como el agente, PRINT_DEMO=on y PRINT_AMS_TRAY.
// Guarda imprimir-capa.jpg (capa 2), imprimir-final.jpg e imprimir-timelapse.mp4 en la carpeta actual,
// y lista la tarjeta de la impresora para ver dónde y en qué formato deja el timelapse.
// Retira antes la pieza anterior: nada comprueba que la placa esté libre.
import { access, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BambuLanPrinter, parseAmsTray } from '../src/bambu-lan.mjs';

const env = process.env;
const file = process.argv[2];
if (!file) {
  console.error('uso: bin/imprimir.mjs <archivo.3mf>');
  process.exit(1);
}
for (const k of ['BAMBU_IP', 'BAMBU_SERIAL', 'BAMBU_ACCESS_CODE']) {
  if (!env[k]) {
    console.error(`[imprimir] falta ${k} (usa node --env-file=<archivo fuera del repo>)`);
    process.exit(1);
  }
}
await access(file);

const demo = env.PRINT_DEMO === 'on';
const amsTray = (() => {
  try {
    return parseAmsTray(env.PRINT_AMS_TRAY);
  } catch (error) {
    console.error(`[imprimir] ${error.message}`);
    process.exit(1);
  }
})();
const p = new BambuLanPrinter({ ip: env.BAMBU_IP, serial: env.BAMBU_SERIAL, accessCode: env.BAMBU_ACCESS_CODE, demo, amsTray });

const t0 = Date.now();
const log = (...a) => {
  const s = Math.floor((Date.now() - t0) / 1000);
  console.log(`${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`, ...a);
};
const foto = async (name) => {
  const f = await p.photo();
  if (f) await writeFile(resolve(name), f);
  log('foto', name, f ? 'ok' : 'no');
};

log(`imprimiendo ${file} (demo ${demo ? 'sí' : 'no'}, ranura AMS ${amsTray ?? 'sin mapear'})`);
await p.start({ job: { numRef: 'prueba-directa' }, model: { file: resolve(file) } });
log('aceptado:', p.print.gcode_state);
let last = '';
let shot = false;
for (;;) {
  const s = await p.status();
  const x = p.print;
  const now = `${x.gcode_state} etapa=${x.stg_cur} capa=${x.layer_num}/${x.total_layer_num} vel=${x.spd_lvl} err=${x.print_error} hms=${JSON.stringify(x.hms ?? [])}`;
  if (now !== last) log(now, `${x.mc_percent}% resta=${x.mc_remaining_time}min`);
  last = now;
  if (!shot && x.layer_num >= 2) {
    shot = true;
    await foto('imprimir-capa.jpg');
  }
  if (s.state !== 'running') {
    log(s.state, s.reason ?? '');
    break;
  }
  await new Promise((r) => setTimeout(r, 3000));
}
await foto('imprimir-final.jpg');

// Timelapse: primero lista lo que hay en la tarjeta (para ver carpeta, formato y fecha que reporta
// la impresora), luego lo pide como el agente y reintenta 2 min por si la impresora aún lo escribe.
const listar = async () => {
  const ftp = await p.ftpFactory();
  try {
    await ftp.access({ host: env.BAMBU_IP, port: 990, user: 'bblp', password: env.BAMBU_ACCESS_CODE, secure: 'implicit', secureOptions: { host: env.BAMBU_IP, rejectUnauthorized: false } });
    for (const dir of ['/', '/timelapse']) {
      try {
        const files = (await ftp.list(dir)).sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0)).slice(0, 8);
        log(`tarjeta ${dir}:`, files.map((f) => `${f.name} ${f.size}B ${f.modifiedAt?.toISOString() ?? f.rawModifiedAt}`).join(' | ') || '(vacía)');
      } catch (error) {
        log(`tarjeta ${dir}: ${error.message}`);
      }
    }
  } catch (error) {
    log('tarjeta: sin acceso', error.message.replaceAll(env.BAMBU_ACCESS_CODE, '***'));
  } finally {
    ftp.close();
  }
};
log('inicio según el agente:', new Date(p.startedAt).toISOString());
await listar();
const tFin = Date.now();
let video = null;
for (let i = 0; !video && Date.now() - tFin < 120_000; i++) {
  if (i) await new Promise((r) => setTimeout(r, 10_000));
  video = await p.timelapse();
  log('timelapse', video ? `ok ${video.length}B a los ${Math.round((Date.now() - tFin) / 1000)}s` : 'aún no');
}
if (video) await writeFile(resolve('imprimir-timelapse.mp4'), video);
else await listar();
p.close();
