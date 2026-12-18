import { execFile, spawn } from 'node:child_process';
import { jpegPipe } from './jpeg-pipe.mjs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

// Adaptador de la Bambu Lab P2S en modo «Solo LAN» + Modo Desarrollador:
//   archivo por FTPS implícito (990, usuario bblp) · órdenes y estado por MQTT TLS (8883, usuario bblp).
// ⚠️ Escrito con el protocolo LAN publicado por la comunidad y probado sólo con clientes falsos
// (print-agent/test/bambu-lan.test.mjs). La prueba con la impresora real la hace el dueño (docs/impresion-p2s.md).

const run = promisify(execFile);
const RUNNING = new Set(['PREPARE', 'SLICING', 'RUNNING', 'PAUSE']);

/** Ranura del AMS (entero desde 0). Sin valor: carrete externo. */
export function parseAmsTray(raw) {
  if (raw == null || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`PRINT_AMS_TRAY inválida: ${raw} (entero desde 0)`);
  return Number(raw);
}

/** Los .mp4 de /timelapse; lista vacía si la carpeta aún no existe (tarjeta recién formateada). */
async function listVideos(ftp) {
  try {
    return (await ftp.list('/timelapse')).filter((f) => f.name.endsWith('.mp4'));
  } catch (error) {
    if (error.code === 550) return [];
    throw error;
  }
}

export class BambuLanPrinter {
  constructor({ ip, serial, accessCode, mqttConnect, ftpFactory, startTimeoutMs = 90_000, now = Date.now, log = console, ffmpeg = 'ffmpeg', demo = false, amsTray, frameEverySec = 0, cropBox = '0.5:0.5:0.3:0.45', maxRecordSec = 3600 }) {
    if (!ip || !serial || !accessCode) throw new Error('faltan BAMBU_IP, BAMBU_SERIAL o BAMBU_ACCESS_CODE');
    Object.assign(this, { ip, serial, accessCode, startTimeoutMs, now, log, ffmpeg, demo, amsTray, frameEverySec, cropBox });
    this.maxRecordSec = maxRecordSec; // tope de la grabación (la impresión se corta a los 45 min en agent.mjs)
    this.recording = null; // grabación propia: un cuadro cada `frameEverySec` s de la cámara
    this.mqttConnect = mqttConnect ?? (async (url, opts) => (await import('mqtt')).default.connect(url, opts));
    this.ftpFactory = ftpFactory ?? (async () => new (await import('basic-ftp')).Client());
    this.print = {}; // último estado reportado por la impresora (se va fusionando)
    this.client = null;
    this.videosBefore = null; // timelapses que ya había al arrancar la impresión
  }

  async connect() {
    if (this.client) return this.client;
    const client = await this.mqttConnect(`mqtts://${this.ip}:8883`, {
      username: 'bblp',
      password: this.accessCode,
      rejectUnauthorized: false, // la P2S usa un certificado propio
      reconnectPeriod: 5_000,
      connectTimeout: 15_000,
    });
    client.on('message', (_topic, payload) => {
      try {
        Object.assign(this.print, JSON.parse(String(payload))?.print ?? {});
      } catch {
        /* mensajes que no son JSON se ignoran */
      }
    });
    client.subscribe(`device/${this.serial}/report`);
    this.client = client;
    return client;
  }

  /** Sube el .3mf y, en la misma sesión, anota qué timelapses había antes de imprimir. */
  async uploadFile(file) {
    await this.withFtp(async (ftp) => {
      this.videosBefore = await listVideos(ftp).then((files) => new Set(files.map((f) => f.name)), (error) => {
        this.log.warn(`[bambu] no se pudo listar /timelapse: ${error.message}`);
        return null;
      });
      await ftp.uploadFrom(file, basename(file));
    });
    return basename(file);
  }

  async start({ job, model }) {
    const client = await this.connect();
    const remote = await this.uploadFile(model.file);
    this.print = { gcode_state: undefined };
    const demo = this.demo && !model.normal; // la nave ignora PRINT_DEMO: nivela y usa la velocidad del G-code
    this.speedPending = demo;
    this.sawLayerZero = false;
    const command = {
      print: {
        sequence_id: '0',
        command: 'project_file',
        param: 'Metadata/plate_1.gcode',
        subtask_name: `ghosty-${job.numRef}`,
        url: `ftp:///${remote}`,
        timelapse: true,
        bed_leveling: !demo, // demo: sin nivelar, para arrancar antes
        flow_cali: false,
        vibration_cali: !demo,
        layer_inspect: false,
        use_ams: this.amsTray !== undefined || this.amsMap !== undefined, // sin ranura: carrete externo, como antes
        // ranura del AMS, contando desde 0. amsMap (varios filamentos) manda: posición i = filamento i+1 del 3MF
        ...((this.amsMap ?? (this.amsTray !== undefined && [this.amsTray])) && { ams_mapping: this.amsMap ?? [this.amsTray] }),
        project_id: '0',
        profile_id: '0',
        task_id: '0',
        subtask_id: '0',
      },
    };
    await new Promise((resolve, reject) => client.publish(`device/${this.serial}/request`, JSON.stringify(command), (error) => (error ? reject(error) : resolve())));
    await this.startRecording();
    // La impresora tiene que pasar a preparar/imprimir; si no, no aceptó el trabajo.
    const deadline = this.now() + this.startTimeoutMs;
    while (!RUNNING.has(this.print.gcode_state)) {
      // Un FAILED de la impresión anterior puede seguir en sus reportes: sólo cuenta que pase a preparar/imprimir.
      if (this.now() > deadline) {
        await this.discardRecording();
        throw new Error('la impresora no respondió al enviar el trabajo');
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  rtspUrl() {
    return `rtsps://bblp:${this.accessCode}@${this.ip}:322/streaming/live/1`;
  }

  redact(message) {
    return String(message).replaceAll(this.accessCode, '***');
  }

  /**
   * El timelapse de la impresora saca un cuadro por capa: una pieza chica dura ~1 s. Por eso se graba aparte:
   * un cuadro de la cámara cada `frameEverySec` s, que luego se junta a 15 cuadros/s y se acerca a la pieza.
   */
  async startRecording() {
    await this.discardRecording();
    if (!this.frameEverySec) return;
    try {
      const dir = await mkdtemp(join(tmpdir(), 'timelapse-'));
      const proc = spawn(this.ffmpeg, ['-loglevel', 'error', '-rtsp_transport', 'tcp', '-tls_verify', '0', '-t', String(this.maxRecordSec), '-i', this.rtspUrl(), '-vf', `fps=1/${this.frameEverySec}`, '-q:v', '3', join(dir, 'f_%05d.jpg')], { stdio: 'ignore' });
      proc.on('error', (error) => this.log.warn(`[bambu] no se pudo grabar el timelapse propio: ${error.message}`));
      this.recording = { dir, proc };
    } catch (error) {
      this.log.warn(`[bambu] no se pudo grabar el timelapse propio: ${error.message}`);
    }
  }

  /** Detiene la grabación y devuelve la carpeta con los cuadros (o null). */
  async stopRecording() {
    const rec = this.recording;
    this.recording = null;
    if (!rec) return null;
    if (rec.proc.exitCode === null) {
      await new Promise((resolve) => {
        rec.proc.once('exit', resolve);
        rec.proc.kill('SIGINT'); // ffmpeg cierra el último cuadro con SIGINT
        setTimeout(() => (rec.proc.kill('SIGKILL'), resolve()), 5_000).unref();
      });
    }
    return rec.dir;
  }

  /** Corta la grabación y borra los cuadros (el trabajo falló o se cerró el agente). */
  async discardRecording() {
    const dir = await this.stopRecording();
    if (dir) await rm(dir, { recursive: true, force: true });
  }

  /** Junta los cuadros en un mp4 acercado a la pieza; null si no hay suficientes. */
  async encodeRecording(dir) {
    try {
      if ((await readdir(dir)).length < 8) return null;
      const out = join(dir, 'timelapse.mp4');
      const [cw, ch, cx, cy] = this.cropBox.split(':');
      const crop = this.cropBox === 'full' ? '' : `crop=iw*${cw}:ih*${ch}:iw*${cx}:ih*${cy},`;
      await run(this.ffmpeg, ['-loglevel', 'error', '-y', '-framerate', '15', '-i', join(dir, 'f_%05d.jpg'), '-vf', `${crop}scale=1280:-2,format=yuv420p`, '-c:v', 'libx264', '-crf', '23', '-movflags', '+faststart', out], { timeout: 120_000 });
      return await readFile(out);
    } catch (error) {
      this.log.warn(`[bambu] no se pudo armar el timelapse propio: ${error.message}`);
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async status() {
    await this.connect();
    const state = this.print.gcode_state;
    if (state === 'FINISH') return { state: 'finished' };
    if (state === 'FAILED') return { state: 'failed', reason: `la impresora reportó fallo${this.print.print_error ? ` (código ${this.print.print_error})` : ''}` };
    // Modo demo: velocidad «sport» (print_speed: 1 silencio, 2 estándar, 3 sport, 4 ludicrous; spd_lvl usa la misma escala).
    // Se manda ya en la primera capa, porque el G-code de arranque la reinicia.
    // Al arrancar la impresora aún reporta la capa del trabajo anterior: sólo vale la 1 después de ver la 0.
    if (this.print.layer_num === 0) this.sawLayerZero = true;
    if (this.speedPending && this.sawLayerZero && state === 'RUNNING' && this.print.layer_num >= 1) {
      this.client.publish(`device/${this.serial}/request`, JSON.stringify({ print: { sequence_id: '0', command: 'print_speed', param: '3' } }), () => {});
      this.speedPending = false;
    }
    if (RUNNING.has(state)) return { state: 'running', progress: this.print.mc_percent };
    throw new Error(`estado inesperado de la impresora: ${state ?? 'sin datos'}`);
  }

  /**
   * Un cuadro de la cámara. Si ya hay transmisión, se reusa ese cuadro: la P2S sólo atiende
   * un cliente RTSP y un segundo ffmpeg deja el video congelado.
   */
  async photo() {
    if (this.liveOn()) return this.latestLiveFrame();
    this.stopSnapshot();
    return await new Promise((resolve) => {
      const chunks = [];
      let settled = false;
      const finish = (frame) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(frame?.length ? frame : null);
      };
      const proc = spawn(this.ffmpeg, [
        '-loglevel', 'error', '-rtsp_transport', 'tcp', '-tls_verify', '0', '-i', this.rtspUrl(),
        '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', '-',
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
      this.snapshotProc = proc;
      const timer = setTimeout(() => {
        this.stopSnapshot();
        finish(null);
      }, 30_000);
      proc.stdout?.on('data', (chunk) => chunks.push(chunk));
      // Sin listener, un EPIPE del stdout (ffmpeg matado por stopSnapshot) tumba el proceso del agente.
      proc.stdout?.on('error', (error) => this.warnStreamError('sin foto', error));
      proc.on('error', (error) => this.log.warn(`[bambu] sin foto: ${this.redact(error.message)}`));
      proc.on('exit', () => {
        if (this.snapshotProc === proc) this.snapshotProc = null;
        finish(this.liveOn() ? null : Buffer.concat(chunks));
      });
    });
  }

  latestLiveFrame() {
    return this.latestFrame ? Buffer.from(this.latestFrame) : null;
  }

  stopSnapshot() {
    const proc = this.snapshotProc;
    this.snapshotProc = null;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    proc.killed = true;
    proc.kill('SIGKILL');
  }

  /**
   * Deja ffmpeg convirtiendo el RTSP a JPEG seguidos. El código de acceso se queda en este proceso:
   * el servidor sólo recibe los cuadros. `spawnImpl` existe para las pruebas.
   */
  startLive({ onFrame, spawnImpl = spawn }) {
    this.stopLive();
    this.stopSnapshot();
    const proc = spawnImpl(this.ffmpeg, [
      '-loglevel', 'error', '-rtsp_transport', 'tcp', '-tls_verify', '0',
      '-fflags', 'nobuffer', '-flags', 'low_delay', '-use_wallclock_as_timestamps', '1',
      '-i', this.rtspUrl(),
      '-an', '-vf', 'scale=960:-2', '-r', '5', '-q:v', '6', '-f', 'image2pipe', '-c:v', 'mjpeg', '-',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    this.liveProc = proc;
    let lastFrameAt = Date.now();
    const stall = setInterval(() => {
      if (this.liveProc !== proc) {
        clearInterval(stall);
        return;
      }
      if (Date.now() - lastFrameAt < 4_000) return;
      this.log.warn('[bambu] la cámara en vivo se quedó sin cuadros; se reabre');
      proc.kill('SIGKILL');
    }, 1_000);
    stall.unref?.();
    proc.on('error', (error) => this.log.warn(`[bambu] cámara en vivo: ${this.redact(error.message)}`));
    proc.on('exit', (code, signal) => {
      clearInterval(stall);
      if (this.liveProc === proc) this.liveProc = null;
      if (signal === 'SIGKILL') return;
      if (code) this.log.warn(`[bambu] la cámara en vivo se cortó (${code})`);
    });
    if (!proc.stdout) return;
    proc.stdout.on('error', (error) => this.warnStreamError('cámara en vivo', error));
    proc.stdout.on('data', jpegPipe((jpeg) => {
      lastFrameAt = Date.now();
      this.latestFrame = jpeg;
      onFrame(jpeg);
    }));
  }

  /**
   * Error del stdout de ffmpeg. Un EPIPE es lo esperado cuando lo matamos a propósito (stopSnapshot/stopLive):
   * no se loguea; cualquier otro sí, pero nunca sin listener.
   */
  warnStreamError(what, error) {
    if (error?.code === 'EPIPE' || error?.code === 'ECONNRESET') return;
    this.log.warn(`[bambu] ${what}: ${this.redact(error.message)}`);
  }

  stopLive() {
    const proc = this.liveProc;
    this.liveProc = null;
    this.latestFrame = null;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    proc.killed = true;
    proc.kill('SIGKILL');
  }

  liveOn() {
    return Boolean(this.liveProc) && this.liveProc.exitCode === null && !this.liveProc.killed;
  }

  /** Abre FTPS, corre `use(ftp)` y cierra. */
  async withFtp(use) {
    const ftp = await this.ftpFactory();
    try {
      await ftp.access({ host: this.ip, port: 990, user: 'bblp', password: this.accessCode, secure: 'implicit', secureOptions: { host: this.ip, rejectUnauthorized: false } });
      return await use(ftp);
    } finally {
      ftp.close();
    }
  }

  /**
   * El timelapse que apareció en /timelapse desde que arrancó la impresión; null si no hay.
   * Se compara por nombre: el FTPS de la P2S no da fechas utilizables (`modifiedAt` viene vacío) y su reloj no es el del agente.
   */
  async timelapse() {
    const dir = await this.stopRecording();
    if (dir) {
      const own = await this.encodeRecording(dir);
      if (own) return own;
      this.log.warn('[bambu] timelapse propio insuficiente; se usa el de la impresora');
    }
    if (!this.videosBefore) {
      this.log.warn('[bambu] sin timelapse: no se sabe qué videos había antes de imprimir');
      return null;
    }
    try {
      const nuevos = (await this.withFtp(listVideos)).filter((f) => !this.videosBefore.has(f.name));
      // El nombre lleva fecha y hora (video_AAAA-MM-DD_HH-MM-SS.mp4): el último en orden es el más reciente.
      const latest = nuevos.sort((a, b) => a.name.localeCompare(b.name)).at(-1);
      if (!latest) {
        this.log.warn('[bambu] sin timelapse: no apareció un video nuevo en /timelapse');
        return null;
      }
      const chunks = [];
      const { Writable } = await import('node:stream');
      await this.withFtp((ftp) => ftp.downloadTo(new Writable({ write: (chunk, _e, done) => (chunks.push(chunk), done()) }), `/timelapse/${latest.name}`));
      return Buffer.concat(chunks);
    } catch (error) {
      this.log.warn(`[bambu] sin timelapse: ${error.message}`);
      return null;
    }
  }

  close() {
    this.stopLive();
    this.discardRecording().catch(() => {});
    this.client?.end();
    this.client = null;
  }
}
