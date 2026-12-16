import { execFile } from 'node:child_process';
import { access, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const PIEZAS = ['llavero', 'placa', 'portatarjetas', 'nave'];
const SIN_INICIALES = ['nave']; // el texto ya viene en el modelo; es la pieza «de lucimiento»: siempre en modo normal (ignora PRINT_DEMO)
const INICIALES = /^[A-Z]{1,3}$/;

function check(job) {
  if (!PIEZAS.includes(job.pieza)) throw new Error(`pieza desconocida: ${job.pieza}`);
  if (!SIN_INICIALES.includes(job.pieza) && !INICIALES.test(job.iniciales)) throw new Error(`iniciales inválidas: ${job.iniciales}`);
}

/** Simulador: no necesita archivos. */
export function stubModels() {
  return { resolve: async (job) => (check(job), { file: `${job.pieza}-${job.iniciales}.3mf`, iniciales: job.iniciales }) };
}

/**
 * Modelo de la pieza ya laminado, listo para la P2S.
 * - Con `buildCmd`: se ejecuta `buildCmd <pieza> <iniciales> <salida.3mf>` (sin shell) y debe dejar el .3mf con
 *   las iniciales puestas (p. ej. OpenSCAD con models/<pieza>.scad + Bambu Studio CLI).
 * - Sin `buildCmd`: se usa `<dir>/<pieza>.3mf` tal cual (base de demo ya laminada); las iniciales no se aplican.
 */
export function fileModels({ dir, buildCmd, log = console }) {
  return {
    async resolve(job) {
      check(job);
      if (buildCmd) {
        const out = join(await mkdtemp(join(tmpdir(), 'print-')), `${job.pieza}-${job.iniciales}.3mf`);
        await run(buildCmd, [job.pieza, job.iniciales || '-', out], { timeout: 5 * 60_000 });
        await access(out);
        return { file: out, iniciales: job.iniciales, normal: SIN_INICIALES.includes(job.pieza) };
      }
      const file = resolve(dir, `${job.pieza}.3mf`);
      try {
        await access(file);
      } catch {
        throw new Error(`no hay modelo laminado de ${job.pieza} en ${dir}`);
      }
      if (job.iniciales) log.warn(`[agente] sin PRINT_BUILD_CMD: se imprime ${file} sin aplicar las iniciales ${job.iniciales}`);
      return { file, iniciales: job.iniciales, normal: SIN_INICIALES.includes(job.pieza) };
    },
  };
}
