import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runOnce } from '../src/agent.mjs';
import { createConsole } from '../src/bed.mjs';
import { BambuLanPrinter } from '../src/bambu-lan.mjs';
import { jpegPipe } from '../src/jpeg-pipe.mjs';
import { watchLive } from '../src/live.mjs';
import { stubModels } from '../src/models.mjs';
import { SimulatedPrinter } from '../src/simulator.mjs';

const quiet = { warn() {}, error() {}, log() {} };

test('jpeg: un cuadro partido en trozos sale entero', () => {
  const frames = [];
  const push = jpegPipe((frame) => frames.push(frame));
  const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9, 0xff, 0xd8, 0x02, 0xff, 0xd9]);
  push(jpeg.subarray(0, 1));
  push(jpeg.subarray(1, 4));
  push(jpeg.subarray(4));
  assert.equal(frames.length, 2);
  assert.ok(frames[0].equals(jpeg.subarray(0, 5)));
  assert.ok(frames[1].equals(jpeg.subarray(5)));
});

test('imprimir no abre la cámara aunque la pieza esté en la cama', async () => {
  const printer = new SimulatedPrinter({ ticks: 1 });
  let opened = 0;
  printer.startLive = () => { opened += 1; };
  const api = {
    next: async () => ({ numRef: '1234567', pieza: 'llavero', iniciales: 'AB' }),
    report: async () => {},
    upload: async () => {},
  };
  await runOnce({ api, printer, models: stubModels(), log: quiet, sleep: async () => {} });
  assert.equal(opened, 0);
  assert.equal(printer.started.length, 1);
});

test('la cámara sigue apagada mientras imprime, hasta en vivo, y corte la cierra', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const commands = createConsole({ input, output });
  let wanted = false;
  const frames = [];
  let open = false;
  const printer = new SimulatedPrinter({ ticks: 3 });
  await printer.start({ job: { numRef: '1', pieza: 'llavero', iniciales: 'AB' }, model: {} });
  assert.equal((await printer.status()).state, 'running');
  printer.startLive = ({ onFrame }) => {
    open = true;
    onFrame(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  };
  printer.stopLive = () => { open = false; };
  printer.liveOn = () => open;
  const api = {
    liveSet: async (on) => { wanted = on; },
    liveWanted: async () => ({ on: wanted }),
    liveFrame: async (frame) => { frames.push(frame); },
  };
  const stop = new AbortController();
  let step = 0;
  const done = watchLive({
    api,
    printer,
    commands,
    signal: stop.signal,
    log: quiet,
    sleep: async () => {
      step += 1;
      if (step === 1) {
        assert.equal(open, false);
        input.write('en vivo\n');
      } else if (step === 2) {
        assert.equal(open, true);
        assert.equal(frames.length, 1);
        input.write('corte\n');
      } else {
        assert.equal(open, false);
        assert.equal(wanted, false);
        stop.abort();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  });
  await done;
  commands.close();
});

test('en vivo en la terminal no confirma la cama', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const commands = createConsole({ input, output });
  let heard = null;
  commands.onLive((command) => { heard = command; });
  let confirmed = false;
  const waiting = commands.waitLibre(new AbortController().signal).then(() => { confirmed = true; });
  input.write('en vivo\n');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(confirmed, false);
  assert.equal(heard, 'en vivo');
  input.write('libre\n');
  await waiting;
  assert.equal(confirmed, true);
  commands.close();
});

test('ffmpeg en vivo entrega MJPEG y corte mata el proceso sin registrar el código', async () => {
  const warnings = [];
  const stdout = new PassThrough();
  const proc = new EventEmitter();
  proc.stdout = stdout;
  proc.exitCode = null;
  let killed = false;
  proc.kill = () => { killed = true; proc.killed = true; proc.exitCode = 0; };
  let args = [];
  const printer = new BambuLanPrinter({
    ip: '10.0.0.1',
    serial: 'SERIE',
    accessCode: 'codigo',
    log: { warn: (message) => warnings.push(message) },
    mqttConnect: async () => { throw new Error('no'); },
    ftpFactory: async () => { throw new Error('no'); },
  });
  const frames = [];
  printer.startLive({
    onFrame: (frame) => frames.push(frame),
    spawnImpl: (cmd, argv) => {
      args = [cmd, ...argv];
      return proc;
    },
  });
  assert.ok(args.includes('image2pipe'));
  assert.ok(args.includes('-use_wallclock_as_timestamps'));
  assert.ok(args.some((part) => part.includes('rtsps://bblp:codigo@10.0.0.1:322/streaming/live/1')));
  const jpeg = Buffer.from([0xff, 0xd8, 0x00, 0xff, 0xd9]);
  stdout.write(jpeg.subarray(0, 3));
  stdout.write(jpeg.subarray(3));
  assert.equal(frames.length, 1);
  assert.ok(frames[0].equals(jpeg));
  proc.emit('error', new Error('falló codigo'));
  assert.match(warnings.join('\n'), /falló \*\*\*/);
  assert.equal(warnings.join('\n').includes('codigo'), false);
  printer.stopLive();
  assert.equal(killed, true);
  assert.equal(printer.liveOn(), false);
});

test('la foto de la cama no abre otro RTSP mientras la cámara está en vivo', async () => {
  let spawns = 0;
  const printer = new BambuLanPrinter({
    ip: '10.0.0.1',
    serial: 'SERIE',
    accessCode: 'codigo',
    log: quiet,
    mqttConnect: async () => { throw new Error('no'); },
    ftpFactory: async () => { throw new Error('no'); },
  });
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.exitCode = null;
  proc.kill = () => { proc.killed = true; proc.exitCode = 0; };
  printer.startLive({
    onFrame() {},
    spawnImpl() {
      spawns += 1;
      return proc;
    },
  });
  const jpeg = Buffer.from([0xff, 0xd8, 0x00, 0xff, 0xd9]);
  proc.stdout.write(jpeg);
  const photo = await printer.photo();
  assert.equal(spawns, 1);
  assert.ok(photo.equals(jpeg));
  printer.stopLive();
});
