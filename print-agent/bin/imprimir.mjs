#!/usr/bin/env node
// Prueba directa de la P2S, sin servidor ni cola: sube un .3mf ya laminado, lo imprime y registra el avance.
//   node --env-file=$HOME/.print-agent.env bin/imprimir.mjs models/llavero-PEL-demo.3mf
// Lee BAMBU_IP, BAMBU_SERIAL, BAMBU_ACCESS_CODE y, como el agente, PRINT_DEMO=on y PRINT_AMS_TRAY.
// Guarda imprimir-capa.jpg (capa 2), imprimir-final.jpg e imprimir-timelapse.mp4 en la carpeta actual,
// y lista la tarjeta de la impresora para ver dónde y en qué formato deja el timelapse.
// Retira antes la pieza anterior: nada comprueba que la placa esté libre.
import { access, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { BambuLanPrinter, parseAmsTray } from '../src/bambu-lan.mjs';
import { createApi } from '../src/api.mjs';

const env = process.env;
// --ams=3,1 --material=PLA: varios filamentos. La posición i es la ranura del AMS (desde 0) del filamento i+1 del 3MF.
const flags = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));
const file = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!file) {
  console.error('uso: bin/imprimir.mjs [--ams=3,1 --material=PLA] <archivo.3mf>');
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
let amsTray = (() => {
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

// Material: el laminado es PETG. Busca en el AMS la ranura con PETG y la usa; ignora PRINT_AMS_TRAY.
// Si no hay PETG, o hay más de uno, cancela sin enviar nada.
const MATERIAL = flags.material ?? 'PETG';
await p.connect();
await new Promise((r) => setTimeout(r, 3000));
if (flags.ams) {
  // Varios filamentos: las ranuras las dices tú; sólo se comprueba que existan y sean del material.
  const mapa = flags.ams.split(',').map(Number);
  const trays = (p.print.ams?.ams ?? []).flatMap((u) => u.tray ?? []);
  const mal = mapa.filter((n) => !Number.isInteger(n) || trays.find((t) => Number(t.id) === n)?.tray_type !== MATERIAL);
  if (mal.length) {
    console.log(`Cancelado: ranura(s) ${mal.join(', ')} no son ${MATERIAL} en el AMS. No se envió nada.`);
    p.close();
    process.exit(1);
  }
  p.amsMap = mapa;
  amsTray = mapa[0];
  mapa.forEach((n, i) => { const t = trays.find((x) => Number(x.id) === n); log(`filamento ${i + 1} -> ranura AMS ${n}: ${t.tray_type} ${t.tray_sub_brands ?? ''} #${t.tray_color} (ok)`); });
}
const ranuras = (p.print.ams?.ams ?? []).flatMap((u) => u.tray ?? []).filter((t) => t.tray_type === MATERIAL);
if (!flags.ams && ranuras.length !== 1) {
  const quien = ranuras.length ? `hay ${ranuras.length} ranuras con ${MATERIAL}` : `no hay ${MATERIAL} en el AMS`;
  console.log(`Cancelado: ${quien}. No se envió nada.`);
  p.close();
  process.exit(1);
}
if (!flags.ams) {
  p.amsTray = Number(ranuras[0].id);
  amsTray = p.amsTray;
  log(`ranura AMS ${amsTray}: ${MATERIAL} ${ranuras[0].tray_sub_brands ?? ''} (ok)`);
}

// En vivo: si hay servidor configurado, empuja los cuadros de la cámara a /en-vivo como lo hace el agente.
// Arranca antes de confirmar, para que veas en /en-vivo si llega video antes de imprimir.
// Detén el agente antes (si corre, también abre la cámara y dos clientes RTSP la congelan).
// Requiere que /en-vivo esté encendido (desde /en-vivo/control); el servidor descarta cuadros si no.
let stopEnVivo = () => {};
if (env.PRINT_SERVER_URL && env.PRINT_AGENT_TOKEN && p.startLive) {
  await p.connect();
  const api = createApi({ baseUrl: env.PRINT_SERVER_URL, token: env.PRINT_AGENT_TOKEN });
  let sending = false;
  let lastAt = 0;
  p.startLive({
    onFrame(jpeg) {
      const ahora = Date.now();
      if (sending || ahora - lastAt < 1000) return;
      sending = true;
      lastAt = ahora;
      api.liveFrame(jpeg).catch((error) => log('en vivo: cuadro no enviado', error.message)).finally(() => { sending = false; });
    },
  });
  stopEnVivo = () => p.stopLive?.();
  log('en vivo: enviando cuadros a', env.PRINT_SERVER_URL);
}

// Confirmación: nada se manda a la impresora hasta que escribas «imprime». Confirma antes que la placa está libre.
if (demo) {
  log('AVISO: PRINT_DEMO=on. La P2S NO nivela la cama ni calibra la vibración en esta impresión (salieron líneas marcadas y un defecto en el perchero). Para nivelar, deja PRINT_DEMO apagado o normal.');
}
const rl = createInterface({ input: process.stdin, output: process.stdout });
const respuesta = await rl.question('Placa libre y /en-vivo viéndose? Escribe «imprime» para mandar: ');
rl.close();
if (respuesta.trim() !== 'imprime') {
  stopEnVivo();
  p.close();
  console.log('cancelado, no se envió nada');
  process.exit(0);
}

log(`imprimiendo ${file} (demo ${demo ? 'sí' : 'no'}, ranura AMS ${p.amsMap ? p.amsMap.join(',') : (amsTray ?? 'sin mapear')})`);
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
stopEnVivo();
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
