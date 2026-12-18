import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runForever, runOnce } from '../src/agent.mjs';
import { BambuLanPrinter, parseAmsTray } from '../src/bambu-lan.mjs';
import { stubModels } from '../src/models.mjs';
import { SimulatedPrinter } from '../src/simulator.mjs';

const quiet = { warn() {}, error() {}, log() {} };

function fakeApi(job = { numRef: '1234567', pieza: 'llavero', iniciales: 'AB' }, { uploadFails = false } = {}) {
  const calls = [];
  let pending = job;
  return {
    calls,
    next: async () => {
      const current = pending;
      pending = null;
      return current;
    },
    report: async (...args) => calls.push(['report', ...args]),
    upload: async (n, kind) => {
      if (uploadFails) throw new Error('sin red');
      calls.push(['upload', kind]);
    },
  };
}

test('éxito: imprimiendo → foto → timelapse → terminado', async () => {
  const api = fakeApi();
  await runOnce({ api, printer: new SimulatedPrinter({ ticks: 2 }), models: stubModels(), log: quiet, sleep: async () => {} });
  assert.deepEqual(api.calls, [['report', '1234567', 'imprimiendo'], ['upload', 'foto'], ['upload', 'timelapse'], ['report', '1234567', 'terminado']]);
});

test('sin trabajos no hace nada', async () => {
  const api = fakeApi(null);
  assert.equal(await runOnce({ api, printer: new SimulatedPrinter(), models: stubModels(), log: quiet }), null);
});

test('la foto o el timelapse fallidos no impiden terminar', async () => {
  const api = fakeApi(undefined, { uploadFails: true });
  await runOnce({ api, printer: new SimulatedPrinter(), models: stubModels(), log: quiet, sleep: async () => {} });
  assert.deepEqual(api.calls.at(-1), ['report', '1234567', 'terminado']);
});

test('el timelapse que tarda en cerrarse se reintenta y se sube al aparecer', async () => {
  const api = fakeApi();
  const printer = new SimulatedPrinter();
  let intentos = 0;
  printer.timelapse = async () => (++intentos < 3 ? null : Buffer.from('mp4'));
  await runOnce({ api, printer, models: stubModels(), log: quiet, sleep: async () => {} });
  assert.equal(intentos, 3);
  assert.ok(api.calls.some((c) => c[0] === 'upload' && c[1] === 'timelapse'));
});

test('sin timelapse tras la ventana de espera: no se sube y el trabajo termina', async () => {
  const api = fakeApi();
  const printer = new SimulatedPrinter();
  let t = 0;
  let intentos = 0;
  printer.timelapse = async () => (intentos++, null);
  await runOnce({ api, printer, models: stubModels(), log: quiet, now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(intentos, 13); // 0, 10 s, …, 120 s
  assert.ok(!api.calls.some((c) => c[0] === 'upload' && c[1] === 'timelapse'));
  assert.deepEqual(api.calls.at(-1), ['report', '1234567', 'terminado']);
});

test('falla de la impresora a media impresión → error con el motivo, sin terminar', async () => {
  const api = fakeApi();
  await runOnce({ api, printer: new SimulatedPrinter({ fail: 'print', ticks: 3 }), models: stubModels(), log: quiet, sleep: async () => {} });
  assert.deepEqual(api.calls.at(-1), ['report', '1234567', 'error', 'simulador: filamento atascado']);
  assert.ok(!api.calls.some((c) => c[2] === 'terminado'));
});

test('la nave se imprime sin iniciales', async () => {
  const api = fakeApi({ numRef: '1', pieza: 'nave', iniciales: '' });
  const printer = new SimulatedPrinter({ ticks: 2 });
  await runOnce({ api, printer, models: stubModels(), log: quiet, sleep: async () => {} });
  assert.equal(printer.started.length, 1);
  assert.equal(printer.started[0].pieza, 'nave');
});

test('iniciales o pieza inválidas se rechazan antes de imprimir', async () => {
  for (const job of [{ numRef: '1', pieza: 'llavero', iniciales: 'abcd' }, { numRef: '1', pieza: 'taza', iniciales: 'AB' }]) {
    const api = fakeApi(job);
    const printer = new SimulatedPrinter();
    await runOnce({ api, printer, models: stubModels(), log: quiet });
    assert.equal(printer.started.length, 0);
    assert.equal(api.calls[0][2], 'error');
  }
});

test('tiempo máximo de impresión excedido → error', async () => {
  const api = fakeApi();
  let t = 0;
  await runOnce({ api, printer: new SimulatedPrinter({ ticks: 99 }), models: stubModels(), log: quiet, sleep: async () => {}, now: () => (t += 60_000), printTimeoutMs: 120_000 });
  assert.match(api.calls.at(-1)[3], /tiempo máximo/);
});

test('latido: mientras imprime reporta «imprimiendo» cada heartbeatMs', async () => {
  const api = fakeApi();
  let t = 0;
  await runOnce({ api, printer: new SimulatedPrinter({ ticks: 6 }), models: stubModels(), log: quiet, sleep: async () => {}, now: () => (t += 10_000), heartbeatMs: 30_000 });
  assert.ok(api.calls.filter((c) => c[0] === 'report' && c[2] === 'imprimiendo').length > 1);
});

// ── Adaptador Bambu LAN con MQTT y FTPS falsos ─────────────────────────────────
function fakeBambu({ states = ['RUNNING'], startTimeoutMs = 600 } = {}) {
  const handlers = {};
  const published = [];
  const uploaded = [];
  const client = {
    on: (event, fn) => (handlers[event] = fn),
    subscribe: (topic) => published.push(['subscribe', topic]),
    publish: (topic, payload, cb) => {
      published.push([topic, JSON.parse(payload)]);
      // La impresora contesta con su estado después de recibir la orden.
      setTimeout(() => states.forEach((s) => handlers.message('t', JSON.stringify({ print: { gcode_state: s } }))), 5);
      cb();
    },
    end() {},
  };
  const ftp = { access: async (o) => uploaded.push(['access', o.port, o.user, o.secure]), uploadFrom: async (f, name) => uploaded.push(['upload', name]), close() {} };
  const printer = new BambuLanPrinter({ ip: '192.168.1.50', serial: 'SERIAL1', accessCode: 'codigo', mqttConnect: async () => client, ftpFactory: async () => ftp, startTimeoutMs, log: quiet });
  return { printer, published, uploaded, push: (print) => handlers.message('t', JSON.stringify({ print })) };
}

test('Bambu LAN: sube el 3mf por FTPS y manda project_file por MQTT al tópico de su serie', async () => {
  const b = fakeBambu();
  await b.printer.start({ job: { numRef: '7654321' }, model: { file: '/tmp/llavero-AB.3mf' } });
  assert.deepEqual(b.uploaded, [['access', 990, 'bblp', 'implicit'], ['upload', 'llavero-AB.3mf']]);
  const [topic, payload] = b.published.find((p) => p[0] === 'device/SERIAL1/request');
  assert.equal(topic, 'device/SERIAL1/request');
  assert.equal(payload.print.command, 'project_file');
  assert.equal(payload.print.url, 'ftp:///llavero-AB.3mf');
  assert.equal(payload.print.subtask_name, 'ghosty-7654321');
  assert.equal(payload.print.use_ams, false);
  assert.equal(payload.print.ams_mapping, undefined);
  assert.deepEqual(b.published[0], ['subscribe', 'device/SERIAL1/report']);
});

test('Bambu LAN: sin ranura no usa el AMS; con ranura 0 sí la manda', async () => {
  const external = fakeBambu();
  await external.printer.start({ job: { numRef: '1' }, model: { file: '/tmp/a.3mf' } });
  const sent = external.published.find((p) => p[0] === 'device/SERIAL1/request')[1].print;
  assert.equal(sent.use_ams, false);
  assert.equal(sent.ams_mapping, undefined);

  const ams = fakeBambu();
  ams.printer.amsTray = 0;
  await ams.printer.start({ job: { numRef: '1' }, model: { file: '/tmp/a.3mf' } });
  const mapped = ams.published.find((p) => p[0] === 'device/SERIAL1/request')[1].print;
  assert.equal(mapped.use_ams, true);
  assert.deepEqual(mapped.ams_mapping, [0]);

  const multi = fakeBambu();
  multi.printer.amsMap = [3, 1];
  await multi.printer.start({ job: { numRef: '1' }, model: { file: '/tmp/a.3mf' } });
  const two = multi.published.find((p) => p[0] === 'device/SERIAL1/request')[1].print;
  assert.equal(two.use_ams, true);
  assert.deepEqual(two.ams_mapping, [3, 1]);
});

test('PRINT_AMS_TRAY: vacío es carrete externo; un entero vale; lo demás no', () => {
  assert.equal(parseAmsTray(undefined), undefined);
  assert.equal(parseAmsTray(''), undefined);
  assert.equal(parseAmsTray('0'), 0);
  assert.equal(parseAmsTray('3'), 3);
  assert.throws(() => parseAmsTray('abc'), /PRINT_AMS_TRAY/);
  assert.throws(() => parseAmsTray('3.5'), /PRINT_AMS_TRAY/);
});

test('Bambu LAN: si la impresora no pasa a imprimir, falla (no se queda esperando)', async () => {
  const b = fakeBambu({ states: ['IDLE'], startTimeoutMs: 80 });
  await assert.rejects(b.printer.start({ job: { numRef: '1' }, model: { file: '/tmp/x.3mf' } }), /no respondió/);
});

test('Bambu LAN: status traduce gcode_state', async () => {
  const b = fakeBambu();
  await b.printer.start({ job: { numRef: '1' }, model: { file: '/tmp/x.3mf' } });
  assert.equal((await b.printer.status()).state, 'running');
  b.push({ gcode_state: 'FINISH' });
  assert.equal((await b.printer.status()).state, 'finished');
  b.push({ gcode_state: 'FAILED', print_error: 83902465 });
  assert.match((await b.printer.status()).reason, /83902465/);
  b.push({ gcode_state: 'WEIRD' });
  await assert.rejects(b.printer.status(), /inesperado/);
});

test('Bambu LAN: sin IP/serie/código no arranca', () => {
  assert.throws(() => new BambuLanPrinter({ ip: '1.1.1.1' }), /faltan/);
});

test('Bambu LAN: el modo demo no nivela y sube la velocidad una sola vez, ya imprimiendo', async () => {
  const b = fakeBambu();
  b.printer.demo = true;
  const started = b.printer.start({ job: { numRef: '1' }, model: { file: '/tmp/a.3mf' } });
  setTimeout(() => b.push({ gcode_state: 'PREPARE' }), 10);
  await started;
  b.push({ gcode_state: 'RUNNING', layer_num: 5 }); // capa que quedó del trabajo anterior
  await b.printer.status();
  b.push({ layer_num: 0 });
  await b.printer.status();
  b.push({ layer_num: 1 });
  await b.printer.status();
  await b.printer.status();
  const sent = b.published.filter((p) => p[0] !== 'subscribe').map((p) => p[1].print);
  assert.equal(sent[0].bed_leveling, false);
  assert.equal(sent[0].vibration_cali, false);
  assert.equal(sent[0].use_ams, false);
  assert.equal(sent[0].ams_mapping, undefined);
  assert.deepEqual(sent.slice(1).map((c) => [c.command, c.param]), [['print_speed', '3']]);
});

test('cama: no toma ningún trabajo sin confirmación, ni al arrancar ni después de imprimir', async () => {
  const api = fakeApi();
  const next = api.next;
  api.next = async () => (api.calls.push(['next']), next());
  const stop = new AbortController();
  let asked = 0;
  await runForever({
    api,
    printer: new SimulatedPrinter({ ticks: 1 }),
    models: stubModels(),
    log: quiet,
    signal: stop.signal,
    sleep: async () => {},
    bedClear: async () => {
      api.calls.push(['cama']);
      if (++asked === 2) {
        stop.abort();
        throw new Error('cancelado');
      }
    },
  });
  assert.deepEqual(api.calls.map((c) => c[0]), ['cama', 'next', 'report', 'upload', 'upload', 'report', 'cama']);
});
