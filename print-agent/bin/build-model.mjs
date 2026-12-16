#!/usr/bin/env node
// PRINT_BUILD_CMD: build-model.mjs <pieza> <iniciales> <salida.3mf>
// OpenSCAD (models/<pieza>.scad con las iniciales) → STL → Bambu Studio CLI (perfiles P2S del sistema) → .3mf laminado.
// Con PRINT_DEMO=on el G-code de arranque se recorta (ver fastStart): sin nivelar, sin barrido de vibración,
// sin limpieza larga de boquilla ni sonido. Se conservan referenciado, detección de placa, carga del AMS y línea de purga.
// También usa capas de 0.28 mm.
import { execFile } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

// Piezas que no llevan iniciales: ya vienen modeladas en un .3mf (sin laminar) y sólo se laminan.
export const PIEZAS_3MF = { nave: 'starship-spacial.3mf' };

async function main([pieza, iniciales, out]) {
  const fija = PIEZAS_3MF[pieza];
  // Las piezas fijas aceptan «-» (o nada) en lugar de iniciales: build-model.mjs nave - salida.3mf
  if (fija && out === undefined && iniciales) [iniciales, out] = ['', iniciales];
  if (!pieza || !out || (!fija && !iniciales)) throw new Error('uso: build-model.mjs <pieza> <iniciales> <salida.3mf>');
  if (!fija && !/^[A-Z]{1,3}$/.test(iniciales)) throw new Error(`iniciales inválidas: ${iniciales}`);
  const work = await mkdtemp(join(tmpdir(), 'build-'));
  const demo = env.PRINT_DEMO === 'on' && !fija; // la pieza fija (nave) siempre sale en modo normal
  let entrada;
  if (fija) {
    entrada = join(MODELS, fija);
    await access(entrada).catch(() => {
      throw new Error(`no hay modelo ${fija} en ${MODELS}`);
    });
  } else {
    const scad = join(MODELS, `${pieza}.scad`);
    await access(scad).catch(() => {
      throw new Error(`no hay modelo ${pieza}.scad en ${MODELS}`);
    });
    entrada = join(work, `${pieza}-${iniciales}.stl`);
    // Demo: letras de 0.6 mm en vez de 1 mm (menos capas). Sólo aplica a piezas que declaran «relieve».
    const defs = ['-D', `iniciales="${iniciales}"`, ...(demo ? ['-D', 'relieve=0.6'] : [])];
    await run(OPENSCAD, [...defs, '-o', entrada, scad], { timeout: 120_000 });
  }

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
    ['--load-settings', `${files.machine};${files.process}`, '--load-filaments', files.filament, ...(fija ? ['--arrange', '0'] : ['--arrange', '1', '--orient', '0']), '--slice', '0', '--outputdir', work, '--export-3mf', name, entrada],
    { timeout: 4 * 60_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const pos = parsePiecePos(env.PRINT_PIECE_POS);
  if (pos) await movePiece(join(work, name), pos, work, files);
  await copyFile(join(work, name), resolve(out));
}

/** «x,y» en mm sobre la cama (0,0 = esquina frontal izquierda). Vacío = la pieza queda donde la deja `--arrange`. */
export function parsePiecePos(text) {
  if (!text) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!m) throw new Error(`PRINT_PIECE_POS inválido: ${text} (se espera «x,y» en mm)`);
  return [Number(m[1]), Number(m[2])];
}

/** Mueve la pieza dentro del .3mf ya laminado y lo vuelve a laminar sin reacomodar, para que el G-code salga en esa posición. */
async function movePiece(file, [x, y], work, files) {
  const dir = join(work, 'mover');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir);
  await run('unzip', ['-q', file, '-d', dir]);
  const model = join(dir, '3D/3dmodel.model');
  let xml = await readFile(model, 'utf8');
  let moved = 0;
  xml = xml.replace(/(<item\b[^>]*\btransform="(?:\S+ ){9})\S+ \S+( \S+")/, (_, a, b) => {
    moved++;
    return `${a}${x} ${y}${b}`;
  });
  if (!moved) throw new Error('no encontré la pieza en el .3mf para moverla');
  await writeFile(model, xml);
  const movido = join(work, 'movido.3mf');
  await rm(movido, { force: true });
  await run('zip', ['-q', '-r', movido, '.', '-x', '.*'], { cwd: dir });
  await run(STUDIO, ['--arrange', '0', '--slice', '0', '--outputdir', work, '--export-3mf', basename(file), movido], {
    timeout: 4 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[build-model] ${error.message}`);
    process.exit(1);
  });
}
