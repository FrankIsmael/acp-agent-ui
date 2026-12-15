// Impresora simulada para pruebas y demos sin hardware. Misma interfaz que BambuLanPrinter:
//   start({ job, model }) · status() → { state: 'running'|'finished'|'failed', reason? } · photo() · timelapse()
//   startLive({ onFrame }) · stopLive() · liveOn()
// El simulador no tiene cámara: en vivo manda un JPEG mínimo para probar la página.
export class SimulatedPrinter {
  /** fail: 'start' | 'print' | 'unreachable' | null. ticks: consultas de status antes de terminar. */
  constructor({ ticks = 2, fail = null, photo = true, timelapse = true } = {}) {
    Object.assign(this, { ticks, failMode: fail, hasPhoto: photo, hasTimelapse: timelapse });
    this.started = [];
    this.left = 0;
  }

  async start({ job, model }) {
    if (this.failMode === 'start') throw new Error('simulador: la impresora no aceptó el trabajo');
    this.started.push({ numRef: job.numRef, pieza: job.pieza, iniciales: job.iniciales, model });
    this.left = this.ticks;
  }

  async status() {
    if (this.failMode === 'unreachable') throw new Error('simulador: sin respuesta');
    if (this.failMode === 'print' && this.left <= 1) return { state: 'failed', reason: 'simulador: filamento atascado' };
    if (this.left > 0) this.left -= 1;
    return this.left > 0 ? { state: 'running' } : { state: 'finished' };
  }

  async photo() {
    return this.hasPhoto ? Buffer.from([0xff, 0xd8, 0xff, 0xd9]) : null;
  }

  async timelapse() {
    return this.hasTimelapse ? Buffer.from('simulado-mp4') : null;
  }

  startLive({ onFrame }) {
    this.stopLive();
    const send = () => onFrame(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    send();
    this.liveTimer = setInterval(send, 500);
    this.liveTimer.unref?.();
  }

  stopLive() {
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
  }

  liveOn() {
    return Boolean(this.liveTimer);
  }
}
