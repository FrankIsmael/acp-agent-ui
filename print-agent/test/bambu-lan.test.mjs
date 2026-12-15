import assert from 'node:assert/strict';
import test from 'node:test';
import { BambuLanPrinter } from '../src/bambu-lan.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

// Clientes falsos: el FTPS imita a la P2S, que lista sin `modifiedAt`.
function fakes({ videos = [], sinCarpeta = false } = {}) {
  const sd = new Map(videos.map((name) => [name, `contenido de ${name}`]));
  const warnings = [];
  let onMessage;
  const printer = new BambuLanPrinter({
    ip: '10.0.0.1',
    serial: 'SERIE',
    accessCode: 'codigo',
    log: { warn: (message) => warnings.push(message) },
    mqttConnect: async () => ({
      on: (_event, handler) => (onMessage = handler),
      subscribe() {},
      publish: (_topic, _payload, done) => {
        onMessage('', JSON.stringify({ print: { gcode_state: 'RUNNING' } }));
        done();
      },
    }),
    ftpFactory: async () => ({
      access: async () => {},
      uploadFrom: async () => {},
      list: async () => {
        if (sinCarpeta && !sd.size) throw Object.assign(new Error('550 no existe'), { code: 550 });
        return [...sd.keys()].map((name) => ({ name, rawModifiedAt: 'Dec 14 06:28' }));
      },
      downloadTo: async (sink, path) => new Promise((resolve) => sink.end(sd.get(path.replace('/timelapse/', '')), resolve)),
      close() {},
    }),
  });
  const start = () => printer.start({ job: { numRef: '1' }, model: { file: 'pieza.3mf' } });
  return { printer, sd, warnings, start };
}

test('timelapse: baja el video que apareció durante la impresión', async () => {
  const { printer, sd, start } = fakes({ videos: ['video_2026-12-14_14-24-22.mp4'] });
  await start();
  sd.set('video_2026-12-15_10-43-46.mp4', 'video nuevo');
  assert.equal(String(await printer.timelapse()), 'video nuevo');
});

test('timelapse: sin video nuevo no sube uno viejo y lo avisa', async () => {
  const { printer, warnings, start } = fakes({ videos: ['video_2026-12-14_14-24-22.mp4'] });
  await start();
  assert.equal(await printer.timelapse(), null);
  assert.match(warnings.join(), /no apareció un video nuevo/);
});

test('timelapse: en una tarjeta recién formateada, sin la carpeta todavía', async () => {
  const { printer, sd, start } = fakes({ sinCarpeta: true });
  await start();
  sd.set('video_2026-12-15_10-43-46.mp4', 'primer video');
  assert.equal(String(await printer.timelapse()), 'primer video');
});

function fakeFfmpeg() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.exitCode = null;
  proc.kill = () => {};
  return proc;
}

test('en vivo: un EPIPE del stdout de ffmpeg no tumba el agente y no se loguea', () => {
  const { printer, warnings } = fakes();
  const proc = fakeFfmpeg();
  printer.startLive({ onFrame() {}, spawnImpl: () => proc });
  // Sin listener de error en el stdout, esto lanzaría una excepción no capturada.
  assert.doesNotThrow(() => proc.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
  assert.deepEqual(warnings, []);
});

test('en vivo: un error de stdout que no es EPIPE sí se avisa', () => {
  const { printer, warnings } = fakes();
  const proc = fakeFfmpeg();
  printer.startLive({ onFrame() {}, spawnImpl: () => proc });
  proc.stdout.emit('error', Object.assign(new Error('disco lleno'), { code: 'ENOSPC' }));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /cámara en vivo: disco lleno/);
});
