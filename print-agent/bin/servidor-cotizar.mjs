#!/usr/bin/env node
// Cotizador por HTTP, para el box de Linux:
//   POST /cotizar?tipo=3mf|stl[&alto=cm][&un_color=1][&descripcion=…]  (cuerpo = el archivo)
//   GET  /salud
//   POST /cotizar responde 202 {id}; el resultado se consulta en GET /cotizacion?id=<id>
//   (instabox corta las respuestas a los ~20 s y laminar tarda más).
//   POST /parte?subida=<uuid>&n=<0…>   para archivos grandes: el proxy de instabox corta arriba de 32 MB;
//   POST /cotizar?…&subida=<uuid>&partes=<k>   (sin cuerpo) junta las partes y cotiza.
// Todo pide `Authorization: Bearer $COTIZAR_TOKEN`. Lamina una pieza a la vez.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { cotizar } from './cotizar.mjs';

const MAX_BYTES = 200 * 1024 * 1024;
const MAX_EN_ESPERA = 3;
const MAX_PARTES = 32;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PARTES = join(tmpdir(), 'partes');

/** Guarda `origen` en `destino` sin pasar de `max` bytes. */
function guardar(origen, destino, max) {
  let bytes = 0;
  return pipeline(origen, new Transform({
    transform(chunk, _enc, done) {
      bytes += chunk.length;
      done(bytes > max ? Object.assign(new Error('archivo demasiado grande'), { status: 413 }) : null, chunk);
    },
  }), createWriteStream(destino));
}

/** Bytes ya subidos de una pieza, sin contar la parte `salvo` (por si se reenvía). */
async function subidos(dir, salvo) {
  let total = 0;
  for (const nombre of await readdir(dir)) if (nombre !== salvo) total += (await stat(join(dir, nombre))).size;
  return total;
}

/** Borra las subidas que quedaron a medias hace más de una hora. */
async function limpiarViejas() {
  for (const nombre of await readdir(PARTES).catch(() => [])) {
    const ruta = join(PARTES, nombre);
    const info = await stat(ruta).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 3_600_000) await rm(ruta, { recursive: true, force: true });
  }
}

async function* unir(dir, partes) {
  for (let n = 0; n < partes; n++) yield* createReadStream(join(dir, String(n)));
}

const huella = (s) => createHash('sha256').update(s).digest();

export function crearServidor({ token, laminar = cotizar, maxBytes = MAX_BYTES }) {
  if (!token) throw new Error('falta COTIZAR_TOKEN');
  const esperado = huella(`Bearer ${token}`);
  let cola = Promise.resolve();
  let pendientes = 0;
  const trabajos = new Map(); // id → { estado, resultado | error }; se olvidan a la hora

  const responder = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

  return createServer(async (req, res) => {
    if (!timingSafeEqual(huella(req.headers.authorization ?? ''), esperado)) {
      return responder(res, 401, { error: 'no autorizado' });
    }
    let url;
    try {
      url = new URL(req.url, 'http://cotizador');
    } catch {
      return responder(res, 400, { error: 'ruta inválida' });
    }
    if (req.method === 'GET' && url.pathname === '/salud') return responder(res, 200, { ok: true });
    if (req.method === 'GET' && url.pathname === '/cotizacion') {
      const trabajo = trabajos.get(url.searchParams.get('id'));
      return trabajo ? responder(res, 200, trabajo) : responder(res, 404, { error: 'no existe esa cotización' });
    }
    const subida = url.searchParams.get('subida');
    if (subida !== null && !UUID.test(subida)) return responder(res, 400, { error: 'subida inválida' });

    if (req.method === 'POST' && url.pathname === '/parte') {
      const n = Number(url.searchParams.get('n'));
      if (!subida || !Number.isInteger(n) || n < 0 || n >= MAX_PARTES) return responder(res, 400, { error: 'parte inválida' });
      try {
        await limpiarViejas();
        const dir = join(PARTES, subida);
        await mkdir(dir, { recursive: true });
        await guardar(req, join(dir, String(n)), maxBytes - (await subidos(dir, String(n))));
        return responder(res, 200, { ok: true });
      } catch (error) {
        console.error(`[cotizador] ${error.message}`);
        return res.destroyed ? undefined : responder(res, error.status ?? 500, { error: error.message });
      }
    }
    if (req.method !== 'POST' || url.pathname !== '/cotizar') return responder(res, 404, { error: 'no existe' });

    const tipo = url.searchParams.get('tipo');
    const alto = url.searchParams.get('alto');
    if (!['3mf', 'stl'].includes(tipo) || (alto !== null && !(Number(alto) > 0))) {
      return responder(res, 400, { error: 'tipo debe ser 3mf o stl, y alto un número de cm' });
    }
    if (pendientes >= MAX_EN_ESPERA) return responder(res, 503, { error: 'cotizador ocupado' }, { 'retry-after': '60' });

    pendientes++;
    let dir;
    try {
      dir = await mkdtemp(join(tmpdir(), 'subida-'));
      const archivo = join(dir, `pieza.${tipo}`);
      if (subida) {
        const partes = Number(url.searchParams.get('partes'));
        if (!Number.isInteger(partes) || partes < 1 || partes > MAX_PARTES) {
          throw Object.assign(new Error('número de partes inválido'), { status: 400 });
        }
        await guardar(unir(join(PARTES, subida), partes), archivo, maxBytes).catch((error) => {
          throw error.code === 'ENOENT' ? Object.assign(new Error('faltan partes'), { status: 400 }) : error;
        });
        await rm(join(PARTES, subida), { recursive: true, force: true });
      } else {
        await guardar(req, archivo, maxBytes);
      }
      const id = randomUUID();
      const carpeta = dir;
      const turno = cola.then(() => laminar(archivo, {
        altoCm: alto === null ? undefined : Number(alto),
        soloUnColor: url.searchParams.get('un_color') === '1',
        descripcion: url.searchParams.get('descripcion')?.slice(0, 120) || undefined,
      }));
      trabajos.set(id, { estado: 'en_proceso' });
      cola = turno
        .then(
          (resultado) => trabajos.set(id, { estado: 'lista', resultado }),
          (error) => {
            console.error(`[cotizador] ${error.message}`);
            trabajos.set(id, { estado: 'error', error: 'no pude laminar ese archivo' });
          },
        )
        .finally(async () => {
          pendientes--;
          setTimeout(() => trabajos.delete(id), 3_600_000).unref();
          await rm(carpeta, { recursive: true, force: true });
        });
      dir = undefined; // ahora la borra el trabajo
      responder(res, 202, { id });
    } catch (error) {
      console.error(`[cotizador] ${error.message}`);
      if (!res.headersSent && !res.destroyed) {
        responder(res, error.status ?? 500, { error: error.message });
      }
    } finally {
      if (dir) {
        pendientes--;
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.COTIZAR_TOKEN;
  delete process.env.COTIZAR_TOKEN; // que Bambu Studio no lo herede
  const port = Number(process.env.COTIZAR_PORT || 3200);
  crearServidor({ token }).listen(port, '127.0.0.1', () => console.log(`[cotizador] en 127.0.0.1:${port}`));
}
