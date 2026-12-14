#!/usr/bin/env node
// Prueba directa de la P2S, sin servidor ni cola: sube un .3mf ya laminado, lo imprime y registra el avance.
//   node --env-file=$HOME/.print-agent.env bin/imprimir.mjs models/llavero-PEL-demo.3mf
// Lee BAMBU_IP, BAMBU_SERIAL, BAMBU_ACCESS_CODE y, como el agente, PRINT_DEMO=on y PRINT_AMS_TRAY.
// Guarda imprimir-capa.jpg (capa 2) e imprimir-final.jpg en la carpeta actual.
// Retira antes la pieza anterior: nada comprueba que la placa esté libre.
import { access, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BambuLanPrinter } from '../src/bambu-lan.mjs';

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
const amsTray = env.PRINT_AMS_TRAY ? Number(env.PRINT_AMS_TRAY) : undefined;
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
p.close();
