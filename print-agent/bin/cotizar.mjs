#!/usr/bin/env node
// cotizar.mjs <archivo.3mf|.stl> [--alto cm] [--un-color] [--descripcion "café con ojos negros"] [--json]
// Lamina con Bambu Studio CLI (perfiles P2S) y calcula gramos, horas, costo y precio con tarifas.json.
// En Linux: BAMBU_STUDIO y BAMBU_PROFILES apuntan a la instalación local. Requiere unzip y python3.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { flatProfile } from './build-model.mjs';

const run = promisify(execFile);
const env = process.env;
const STUDIO = env.BAMBU_STUDIO || '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio';
const TARIFAS = env.COTIZAR_TARIFAS || fileURLToPath(new URL('../tarifas.json', import.meta.url));
const PRESETS = {
  machine: 'Bambu Lab P2S 0.4 nozzle',
  process: env.COTIZAR_PROCESS || '0.20mm Standard @BBL P2S',
  filament: env.COTIZAR_FILAMENT || 'Bambu PLA Basic @BBL P2S',
};
// Los de la cotización de referencia: 2 paredes, 15 % gyroid, soportes de árbol.
const AJUSTES = {
  wall_loops: '2',
  sparse_infill_density: '15%',
  sparse_infill_pattern: 'gyroid',
  enable_support: '1',
  support_type: 'tree(auto)',
  curr_bed_type: 'Textured PEI Plate',
  // Arachne + thin walls: sin esto las letras de 0.5 mm del texto no se laminan (el morado se pierde).
  wall_generator: 'arachne',
  detect_thin_wall: '1',
};
const MAX_UNZIPPED = 1024 ** 3;
const RUN_OPTS = { timeout: 30 * 60_000, maxBuffer: 64 * 1024 * 1024 };

/** Altura en mm de la pieza más alta, según la salida de `BambuStudio --info`. */
export function parseAlto(info) {
  const altos = [...info.matchAll(/^size_z = ([\d.]+)/gm)].map((m) => Number(m[1]));
  if (!altos.length) throw new Error('no pude leer la altura del modelo');
  return Math.max(...altos);
}

/** Segundos, gramos y filamentos usados (suma de todas las placas), de Metadata/slice_info.config. */
export function parseSliceInfo(xml) {
  const attr = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
  const used = new Map(); // el mismo filamento en varias placas es un solo color
  let segundos = 0;
  let gramos = 0;
  for (const plate of xml.split('</plate>')) {
    const meta = (key) => Number(new RegExp(`key="${key}" value="([\\d.]+)"`).exec(plate)?.[1] ?? 0);
    let plateGrams = 0;
    for (const [tag] of plate.matchAll(/<filament\b[^>]*>/g)) {
      const id = attr(tag, 'id');
      const grams = Number(attr(tag, 'used_g') ?? 0);
      plateGrams += grams;
      const filament = used.get(id) ?? { id: Number(id), color: attr(tag, 'color'), gramos: 0 };
      filament.gramos += grams;
      used.set(id, filament);
    }
    segundos += meta('prediction');
    gramos += meta('weight') || plateGrams;
  }
  if (!segundos || !gramos) throw new Error('el laminado no trae tiempo o peso');
  return { segundos, gramos, filamentos: [...used.values()] };
}

const RATE_KEYS = ['pla_por_kg', 'merma', 'maquina_por_hora', 'kwh', 'consumo_kw', 'mano_obra_por_hora', 'minutos_mano_obra', 'empaque', 'ganancia', 'precio_minimo', 'redondeo', 'vigencia_dias'];

/** Costo y precio en pesos. */
export function calcular({ gramos, segundos }, t) {
  // Una tarifa faltante o mal escrita daría un precio NaN.
  for (const key of RATE_KEYS) {
    if (!Number.isFinite(t[key]) || t[key] < 0) throw new Error(`tarifas.json: "${key}" falta o no es un número válido`);
  }
  if (!t.redondeo) throw new Error('tarifas.json: "redondeo" debe ser mayor que cero');
  const horas = segundos / 3600;
  const costos = {
    material: (gramos / 1000) * t.pla_por_kg * (1 + t.merma),
    luz: horas * t.consumo_kw * t.kwh,
    maquina: horas * t.maquina_por_hora,
    mano_obra: (t.minutos_mano_obra / 60) * t.mano_obra_por_hora,
    empaque: t.empaque,
  };
  const costo = Object.values(costos).reduce((a, b) => a + b, 0);
  const sugerido = Math.ceil((costo * (1 + t.ganancia)) / t.redondeo) * t.redondeo;
  return { horas, costos, costo, precio: Math.max(sugerido, t.precio_minimo) };
}

export function mensajeCliente({ precio, altoCm, colores, descripcion, vigenciaDias }) {
  const color = descripcion || (colores > 1 ? `en ${colores} colores` : 'en un color');
  return `Tu pieza de ${altoCm} cm, ${color}, sale en $${precio} MXN, sin pintar. ` +
    `Precio válido por ${vigenciaDias} días, sujeto a confirmar medidas y modelo.`;
}

/** Deja todo el modelo en el primer filamento: quita el pintado y reasigna los extrusores. */
export async function unColor(entrada, work) {
  const dir = join(work, 'mono');
  // El .3mf viene de un desconocido: ni bombas de descompresión ni enlaces que apunten fuera.
  const { stdout } = await run('unzip', ['-Zt', entrada], RUN_OPTS);
  if (!(Number(/(\d+) bytes uncompressed/.exec(stdout)?.[1]) <= MAX_UNZIPPED)) throw new Error('el .3mf es demasiado grande al descomprimir');
  await run('unzip', ['-q', entrada, '-d', dir], RUN_OPTS);
  const entries = await readdir(dir, { recursive: true });
  for (const rel of entries) {
    if ((await lstat(join(dir, rel))).isSymbolicLink()) throw new Error('el .3mf trae enlaces simbólicos');
  }
  for (const rel of entries) {
    const archivo = join(dir, rel);
    if (rel.endsWith('.model')) {
      const xml = await readFile(archivo, 'latin1');
      await writeFile(archivo, xml.replace(/ paint_color="[^"]*"/g, ''), 'latin1');
    } else if (rel.endsWith('model_settings.config')) {
      const xml = await readFile(archivo, 'utf8');
      await writeFile(archivo, xml.replace(/(key="extruder" value=")\d+/g, '$11'));
    }
  }
  const out = join(work, 'mono.3mf');
  // python3 y no `zip`: el box de Linux no lo trae. -I evita que importe módulos de la carpeta del modelo.
  await run('python3', ['-I', '-m', 'zipfile', '-c', out, ...(await readdir(dir))], { ...RUN_OPTS, cwd: dir });
  await rm(dir, { recursive: true, force: true });
  return out;
}

/** Del .3mf: cuántos filamentos declara. */
async function leerProyecto(entrada) {
  const leer = (ruta) => run('unzip', ['-p', entrada, ruta], RUN_OPTS).then((r) => r.stdout, () => '');
  const config = await leer('Metadata/project_settings.config');
  return {
    filamentos: config ? (JSON.parse(config).filament_colour?.length ?? 1) : 1,
  };
}

export async function cotizar(archivo, { altoCm, soloUnColor, descripcion } = {}) {
  const tarifas = JSON.parse(await readFile(TARIFAS, 'utf8'));
  let entrada = resolve(archivo);
  const es3mf = entrada.toLowerCase().endsWith('.3mf');
  const proyecto = es3mf ? await leerProyecto(entrada) : { filamentos: 1 };
  const work = await mkdtemp(join(tmpdir(), 'cotizar-'));
  try {
    const alto = parseAlto((await run(STUDIO, ['--info', entrada], { ...RUN_OPTS, cwd: work })).stdout);
    const escala = altoCm ? (altoCm * 10) / alto : 1;
    const n = soloUnColor ? 1 : proyecto.filamentos;
    if (soloUnColor && es3mf) entrada = await unColor(entrada, work);

    const files = {};
    for (const [kind, name] of Object.entries(PRESETS)) {
      const cfg = { ...(await flatProfile(kind, name)), from: 'system' };
      if (kind === 'process') Object.assign(cfg, AJUSTES);
      files[kind] = join(work, `${kind}.json`);
      await writeFile(files[kind], JSON.stringify(cfg));
    }
    const salida = join(work, 'out');
    await mkdir(salida);
    const escalar = Math.abs(escala - 1) > 0.001;
    await run(STUDIO, [
      '--load-settings', `${files.machine};${files.process}`,
      '--load-filaments', Array(n).fill(files.filament).join(';'),
      ...(escalar ? ['--scale', escala.toFixed(4), '--ensure-on-bed', '--arrange', '1'] : es3mf ? [] : ['--arrange', '1']),
      '--slice', '0', '--outputdir', salida, '--export-3mf', 'o.3mf', entrada,
    ], { ...RUN_OPTS, cwd: salida });

    const laminado = join(salida, 'o.3mf');
    const info = parseSliceInfo((await run('unzip', ['-p', laminado, 'Metadata/slice_info.config'])).stdout);
    const final = parseAlto((await run(STUDIO, ['--info', laminado], { ...RUN_OPTS, cwd: work })).stdout);
    const cuenta = calcular(info, tarifas);
    const colores = info.filamentos.length || 1;
    const altoFinal = Math.round(final) / 10;
    return {
      altoCm: altoFinal,
      colores,
      gramos: info.gramos,
      filamentos: info.filamentos,
      ...cuenta,
      mensaje: mensajeCliente({
        precio: cuenta.precio, altoCm: altoFinal, colores, descripcion, vigenciaDias: tarifas.vigencia_dias,
      }),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      alto: { type: 'string' },
      'un-color': { type: 'boolean' },
      descripcion: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const altoCm = values.alto ? Number(values.alto.replace(',', '.')) : undefined;
  if (positionals.length !== 1 || (values.alto && !(altoCm > 0))) {
    throw new Error('uso: cotizar.mjs <archivo.3mf|.stl> [--alto cm] [--un-color] [--descripcion texto] [--json]');
  }
  const r = await cotizar(positionals[0], { altoCm, soloUnColor: values['un-color'], descripcion: values.descripcion });
  if (values.json) return console.log(JSON.stringify(r, null, 2));
  const pesos = (x) => `$${x.toFixed(2)}`;
  console.log(`Medida: ${r.altoCm} cm · ${r.colores} color(es) · ${r.gramos.toFixed(1)} g · ${r.horas.toFixed(2)} h`);
  for (const [concepto, monto] of Object.entries(r.costos)) console.log(`  ${concepto.padEnd(10)} ${pesos(monto)}`);
  console.log(`Costo: ${pesos(r.costo)}   Precio sugerido: ${pesos(r.precio)}`);
  console.log(`\nMensaje para el cliente:\n${r.mensaje}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[cotizar] ${error.message}`);
    process.exit(1);
  });
}
