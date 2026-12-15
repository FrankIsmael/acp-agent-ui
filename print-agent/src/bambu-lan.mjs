import { execFile } from 'node:child_process';
import { basename } from 'node:path';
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
  constructor({ ip, serial, accessCode, mqttConnect, ftpFactory, startTimeoutMs = 90_000, now = Date.now, log = console, ffmpeg = 'ffmpeg', demo = false, amsTray }) {
    if (!ip || !serial || !accessCode) throw new Error('faltan BAMBU_IP, BAMBU_SERIAL o BAMBU_ACCESS_CODE');
    Object.assign(this, { ip, serial, accessCode, startTimeoutMs, now, log, ffmpeg, demo, amsTray });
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
    this.speedPending = this.demo;
    this.sawLayerZero = false;
    const command = {
      print: {
        sequence_id: '0',
        command: 'project_file',
        param: 'Metadata/plate_1.gcode',
        subtask_name: `ghosty-${job.numRef}`,
        url: `ftp:///${remote}`,
        timelapse: true,
        bed_leveling: !this.demo, // demo: sin nivelar, para arrancar antes
        flow_cali: false,
        vibration_cali: !this.demo,
        layer_inspect: false,
        use_ams: this.amsTray !== undefined, // sin ranura: carrete externo, como antes
        ...(this.amsTray !== undefined && { ams_mapping: [this.amsTray] }), // ranura del AMS, contando desde 0
        project_id: '0',
        profile_id: '0',
        task_id: '0',
        subtask_id: '0',
      },
    };
    await new Promise((resolve, reject) => client.publish(`device/${this.serial}/request`, JSON.stringify(command), (error) => (error ? reject(error) : resolve())));
    // La impresora tiene que pasar a preparar/imprimir; si no, no aceptó el trabajo.
    const deadline = this.now() + this.startTimeoutMs;
    while (!RUNNING.has(this.print.gcode_state)) {
      // Un FAILED de la impresión anterior puede seguir en sus reportes: sólo cuenta que pase a preparar/imprimir.
      if (this.now() > deadline) throw new Error('la impresora no respondió al enviar el trabajo');
      await new Promise((resolve) => setTimeout(resolve, 500));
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

  /** Un cuadro de la cámara (RTSP de la P2S) con ffmpeg; null si no se puede. */
  async photo() {
    try {
      const { stdout } = await run(
        this.ffmpeg,
        ['-loglevel', 'error', '-rtsp_transport', 'tcp', '-tls_verify', '0', '-i', `rtsps://bblp:${this.accessCode}@${this.ip}:322/streaming/live/1`, '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', '-'],
        { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
      );
      return stdout.length ? stdout : null;
    } catch (error) {
      this.log.warn(`[bambu] sin foto: ${error.message.replaceAll(this.accessCode, '***')}`);
      return null;
    }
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
    this.client?.end();
    this.client = null;
  }
}
