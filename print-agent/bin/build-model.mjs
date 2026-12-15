#!/usr/bin/env node
// PRINT_BUILD_CMD: build-model.mjs <pieza> <iniciales> <salida.3mf>
// OpenSCAD (models/<pieza>.scad con las iniciales) → STL → Bambu Studio CLI (perfiles P2S del sistema) → .3mf laminado.
// Con PRINT_DEMO=on el G-code de arranque se recorta (ver fastStart): sin nivelar, sin barrido de vibración,
// sin limpieza larga de boquilla ni sonido. Se conservan referenciado, detección de placa, carga del AMS y línea de purga.
// También usa capas de 0.28 mm.
import { execFile } from 'node:child_process';
import { access, copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const env = process.env;
const MODELS = resolve(dirname(fileURLToPath(import.meta.url)), '../models');
const STUDIO = env.BAMBU_STUDIO || '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio';
const PROFILES = env.BAMBU_PROFILES || '/Applications/BambuStudio.app/Contents/Resources/profiles/BBL';
const OPENSCAD = env.OPENSCAD || 'openscad';
const PRESETS = {
  machine: 'Bambu Lab P2S 0.4 nozzle',
  process: env.PRINT_PROCESS || '0.24mm Standard @BBL P2S',
  filament: env.PRINT_FILAMENT || 'Bambu PLA Basic @BBL P2S',
};

/** Perfil del sistema con sus `inherits`/`include` ya resueltos (el CLI no los resuelve solo). */
export async function flatProfile(kind, name) {
  const data = JSON.parse(await readFile(join(PROFILES, kind, `${name}.json`), 'utf8'));
  const base = data.inherits ? await flatProfile(kind, data.inherits) : {};
  for (const inc of data.include ?? []) {
    const { name: _n, type: _t, from: _f, ...rest } = await flatProfile(kind, inc);
    Object.assign(base, rest);
  }
  const { inherits: _i, include: _c, ...own } = data;
  return Object.assign(base, own);
}

/** Quita del G-code de arranque lo que tarda y no hace falta con la misma placa ya nivelada. */
export function fastStart(gcode) {
  const cut = (text, from, to, replacement = '') => {
    const a = text.indexOf(from);
    const b = a < 0 ? -1 : text.indexOf(to, a + from.length);
    if (a < 0 || b < 0) throw new Error(`arranque rápido: no encontré «${from.trim()}» … «${to.trim()}» en el G-code de la P2S`);
    return text.slice(0, a) + replacement + text.slice(b + to.length);
  };
  let g = cut(gcode, ';=====printer start sound', ';=====printer start sound ===================');
  // Calibración de extrusión, enfriar/limpiar boquilla, barrido de vibración y nivelación → sólo malla guardada.
  // El corte termina en «bed leveling end»: el calentado de boquilla y la purga que el perfil de la P2S pone después se quedan.
  g = cut(g, ';===== auto extrude cali start', ';===== bed leveling end ================================', [
    ';===== demo: sin nivelar, usa la malla de la última nivelación =====',
    '  M1002 gcode_claim_action : 54',
    '  M190 S[bed_temperature_initial_layer_single] ; espera la cama',
    '  M83',
    '  G1 E-3 F1800 ; retrae tras cargar el filamento',
    '  M400 P500',
    '  G150.2',
    '  G150.1 F8000 ; limpia la boquilla',
    '  G29.2 S1 ; activa la compensación con la malla guardada',
    ';===== demo: fin =====',
  ].join('\n'));
  return g;
}

async function main([pieza, iniciales, out]) {
  if (!pieza || !iniciales || !out) throw new Error('uso: build-model.mjs <pieza> <iniciales> <salida.3mf>');
  if (!/^[A-Z]{1,3}$/.test(iniciales)) throw new Error(`iniciales inválidas: ${iniciales}`);
  const scad = join(MODELS, `${pieza}.scad`);
  await access(scad).catch(() => {
    throw new Error(`no hay modelo ${pieza}.scad en ${MODELS}`);
  });
  const work = await mkdtemp(join(tmpdir(), 'build-'));
  const stl = join(work, `${pieza}-${iniciales}.stl`);
  await run(OPENSCAD, ['-D', `iniciales="${iniciales}"`, '-o', stl, scad], { timeout: 120_000 });

  const demo = env.PRINT_DEMO === 'on';
  const files = {};
  for (const [kind, name] of Object.entries(PRESETS)) {
    const cfg = await flatProfile(kind, name);
    cfg.from = 'system';
    if (kind === 'process') cfg.curr_bed_type = 'Textured PEI Plate';
    // Demo: capas de 0.28 (máximo de la boquilla 0.4); la primera se queda en 0.2 para que pegue bien.
    if (kind === 'process' && demo) {
      cfg.layer_height = '0.28';
      cfg.initial_layer_print_height = '0.2';
    }
    if (kind === 'machine' && demo) cfg.machine_start_gcode = fastStart(cfg.machine_start_gcode);
    files[kind] = join(work, `${kind}.json`);
    await writeFile(files[kind], JSON.stringify(cfg));
  }
  const name = basename(out);
  await run(
    STUDIO,
    ['--load-settings', `${files.machine};${files.process}`, '--load-filaments', files.filament, '--arrange', '1', '--orient', '0', '--slice', '0', '--outputdir', work, '--export-3mf', name, stl],
    { timeout: 4 * 60_000, maxBuffer: 16 * 1024 * 1024 },
  );
  await copyFile(join(work, name), resolve(out));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[build-model] ${error.message}`);
    process.exit(1);
  });
}
