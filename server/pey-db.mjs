import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// Pedidos cobrados con CoDi vía Pey. Mismo wrapper de node:sqlite que
// app/.server/conversation-ids.ts: archivo 0600, WAL y busy_timeout.
export class PeyDb {
  constructor(path) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, 'a', 0o600));
      chmodSync(path, 0o600);
    }
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pey_orders (
        order_id TEXT PRIMARY KEY,
        num_ref TEXT NOT NULL,
        codi_qr_id TEXT,
        qr_string TEXT,
        amount_cents INTEGER NOT NULL,
        pieza TEXT NOT NULL,
        iniciales TEXT NOT NULL,
        ghosty_ref TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
        transaction_id TEXT UNIQUE,
        created_at INTEGER NOT NULL,
        paid_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS pey_orders_codi_qr ON pey_orders (codi_qr_id);
      CREATE INDEX IF NOT EXISTS pey_orders_pending_ref ON pey_orders (num_ref) WHERE status = 'pending';
      CREATE TABLE IF NOT EXISTS pey_webhook_events (
        webhook_id TEXT PRIMARY KEY,
        recibido_en INTEGER NOT NULL,
        resultado TEXT
      );
      -- Cola de impresión: un trabajo por pedido pagado (folio = numRef). Lo toma el agente de impresión.
      CREATE TABLE IF NOT EXISTS print_jobs (
        num_ref TEXT PRIMARY KEY,
        order_id TEXT NOT NULL UNIQUE,
        pieza TEXT NOT NULL,
        iniciales TEXT NOT NULL,
        ghosty_ref TEXT NOT NULL,
        estado TEXT NOT NULL DEFAULT 'en_cola' CHECK (estado IN ('en_cola', 'imprimiendo', 'terminado', 'error')),
        motivo TEXT,
        claimed_by TEXT,
        claimed_at INTEGER,
        heartbeat_at INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        notified_at INTEGER,
        media_token TEXT NOT NULL,
        foto_path TEXT,
        foto_type TEXT,
        timelapse_path TEXT
      );
      CREATE INDEX IF NOT EXISTS print_jobs_queue ON print_jobs (estado, claimed_at, created_at);
      -- Cotizaciones a la medida: las pide el agente de WhatsApp y las aprueba el dueño (server/cotizaciones.mjs).
      CREATE TABLE IF NOT EXISTS cotizaciones (
        id TEXT PRIMARY KEY,
        ghosty_ref TEXT NOT NULL,
        descripcion TEXT NOT NULL,
        alto_cm REAL,
        un_color INTEGER NOT NULL DEFAULT 0,
        estado TEXT NOT NULL DEFAULT 'solicitada' CHECK (estado IN ('solicitada', 'laminando', 'por_aprobar', 'enviada', 'descartada', 'error')),
        resultado TEXT,
        error TEXT,
        precio INTEGER,
        created_at INTEGER NOT NULL
      );
    `);
    // Bases creadas antes de qr_string (#34): se agrega la columna una sola vez.
    const hasQrString = this.db.prepare("SELECT 1 FROM pragma_table_info('pey_orders') WHERE name = 'qr_string'").get();
    if (!hasQrString) this.db.exec('ALTER TABLE pey_orders ADD COLUMN qr_string TEXT');
  }

  /** ¿Algún pedido o trabajo usó ya este numRef? El folio de un trabajo no se puede repetir. */
  numRefTaken(numRef) {
    return Boolean(
      this.db.prepare('SELECT 1 FROM pey_orders WHERE num_ref = ? UNION SELECT 1 FROM print_jobs WHERE num_ref = ?').get(numRef, numRef),
    );
  }

  /** ¿Hay un pedido pendiente con esta referencia? Pey identifica el pago por numRef. */
  pendingNumRef(numRef) {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM pey_orders WHERE num_ref = ? AND status = 'pending'")
        .get(numRef),
    );
  }

  insertOrder({ orderId, numRef, amountCents, pieza, iniciales, ghostyRef, now = Date.now() }) {
    this.db
      .prepare(
        'INSERT INTO pey_orders (order_id, num_ref, amount_cents, pieza, iniciales, ghosty_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(orderId, numRef, amountCents, pieza, iniciales, ghostyRef, now);
  }

  setCodiQrId(orderId, codiQrId) {
    this.db.prepare('UPDATE pey_orders SET codi_qr_id = ? WHERE order_id = ?').run(codiQrId, orderId);
  }

  /** El texto del QR de CoDi, para volver a dibujarlo en GET /api/pedidos/:orderId/qr.png. */
  setQrString(orderId, qrString) {
    this.db.prepare('UPDATE pey_orders SET qr_string = ? WHERE order_id = ?').run(qrString, orderId);
  }

  deleteOrder(orderId) {
    this.db.prepare("DELETE FROM pey_orders WHERE order_id = ? AND status = 'pending'").run(orderId);
  }

  order(orderId) {
    return this.db.prepare('SELECT * FROM pey_orders WHERE order_id = ?').get(orderId);
  }

  /** El pedido de una referencia (el numRef no se repite: ver numRefTaken). */
  orderByNumRef(numRef) {
    return this.db.prepare('SELECT * FROM pey_orders WHERE num_ref = ? ORDER BY created_at DESC LIMIT 1').get(numRef);
  }

  /** El pedido de un pago: por el QR de Banxico y, si no, por la referencia pendiente. */
  orderForPayment({ codiQrId, numRef }) {
    if (codiQrId) {
      const row = this.db
        .prepare('SELECT * FROM pey_orders WHERE codi_qr_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(codiQrId);
      if (row) return row;
    }
    if (!numRef) return undefined;
    return this.db
      .prepare("SELECT * FROM pey_orders WHERE num_ref = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1")
      .get(numRef);
  }

  /** Resultado guardado de un webhook ya recibido (undefined si es nuevo). */
  webhookResult(webhookId) {
    const row = this.db
      .prepare('SELECT resultado FROM pey_webhook_events WHERE webhook_id = ?')
      .get(webhookId);
    return row ? row.resultado ?? 'recibido' : undefined;
  }

  recordWebhook(webhookId, resultado, now = Date.now()) {
    this.db
      .prepare(
        'INSERT INTO pey_webhook_events (webhook_id, recibido_en, resultado) VALUES (?, ?, ?) ON CONFLICT (webhook_id) DO UPDATE SET resultado = excluded.resultado',
      )
      .run(webhookId, now, resultado);
  }

  /**
   * Marca pagado el pedido y registra el webhook en una sola transacción. Devuelve true
   * sólo la primera vez: un pedido ya pagado o una transacción ya usada no cambian nada.
   */
  markPaid({ orderId, transactionId, webhookId, now = Date.now() }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const used = this.db
        .prepare('SELECT 1 FROM pey_orders WHERE transaction_id = ?')
        .get(transactionId);
      const changed = used
        ? 0
        : Number(
            this.db
              .prepare(
                "UPDATE pey_orders SET status = 'paid', transaction_id = ?, paid_at = ? WHERE order_id = ? AND status = 'pending'",
              )
              .run(transactionId, now, orderId).changes,
          );
      // El trabajo de impresión nace aquí y sólo aquí: la primera vez que el pedido pasa a 'paid'.
      if (changed) {
        const paid = this.order(orderId);
        this.db
          .prepare(
            'INSERT OR IGNORE INTO print_jobs (num_ref, order_id, pieza, iniciales, ghosty_ref, created_at, media_token) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .run(paid.num_ref, orderId, paid.pieza, paid.iniciales, paid.ghosty_ref, now, randomBytes(18).toString('hex'));
      }
      this.recordWebhook(webhookId, changed ? 'pagado' : 'repetido', now);
      this.db.exec('COMMIT');
      return changed === 1;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ── Cola de impresión ───────────────────────────────────────────────────────────

  job(ref) {
    return this.db.prepare('SELECT * FROM print_jobs WHERE num_ref = ? OR order_id = ?').get(ref, ref);
  }

  jobByMediaToken(token) {
    return this.db.prepare('SELECT * FROM print_jobs WHERE media_token = ?').get(token);
  }

  /** Toma el trabajo en cola más viejo para un agente. Un solo UPDATE: dos agentes nunca toman el mismo. */
  claimNextJob(agent, now = Date.now()) {
    return this.db
      .prepare(
        `UPDATE print_jobs SET claimed_by = ?, claimed_at = ?, heartbeat_at = ?
         WHERE num_ref = (SELECT num_ref FROM print_jobs WHERE estado = 'en_cola' AND claimed_at IS NULL ORDER BY created_at, num_ref LIMIT 1)
         RETURNING *`,
      )
      .get(agent, now, now);
  }

  /**
   * El agente reporta el estado de su trabajo. { ok: true, job, final } o { ok: false, code }.
   * 'final' sólo es true en el reporte que cierra el trabajo (terminado o error).
   */
  reportJob({ numRef, agent, estado, motivo, now = Date.now() }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const job = this.db.prepare('SELECT * FROM print_jobs WHERE num_ref = ?').get(numRef);
      let result;
      if (!job) result = { ok: false, code: 'no_existe' };
      else if (job.claimed_by !== agent) result = { ok: false, code: 'ajeno' };
      else if (job.estado === 'terminado' || job.estado === 'error') result = { ok: false, code: 'cerrado' };
      else {
        const final = estado === 'terminado' || estado === 'error';
        this.db
          .prepare(
            'UPDATE print_jobs SET estado = ?, motivo = ?, heartbeat_at = ?, started_at = COALESCE(started_at, ?), finished_at = ? WHERE num_ref = ?',
          )
          .run(estado, estado === 'error' ? motivo : null, now, estado === 'en_cola' ? null : now, final ? now : null, numRef);
        result = { ok: true, final, job: this.db.prepare('SELECT * FROM print_jobs WHERE num_ref = ?').get(numRef) };
      }
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Trabajos abandonados: tomado sin imprimir vuelve a la cola; ya imprimiendo pasa a 'error'
   * (no se reimprime solo). Devuelve los que pasaron a error para avisar al cliente.
   */
  sweepJobs(staleMs, now = Date.now()) {
    const cutoff = now - staleMs;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare("UPDATE print_jobs SET claimed_by = NULL, claimed_at = NULL, heartbeat_at = NULL WHERE estado = 'en_cola' AND claimed_at IS NOT NULL AND heartbeat_at < ?")
        .run(cutoff);
      const failed = this.db
        .prepare(
          "UPDATE print_jobs SET estado = 'error', motivo = 'El agente de impresión dejó de reportar mientras imprimía', finished_at = ? WHERE estado = 'imprimiendo' AND heartbeat_at < ? RETURNING *",
        )
        .all(now, cutoff);
      this.db.exec('COMMIT');
      return failed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  setJobMedia(numRef, kind, path, type) {
    if (kind === 'foto') this.db.prepare('UPDATE print_jobs SET foto_path = ?, foto_type = ? WHERE num_ref = ?').run(path, type, numRef);
    else this.db.prepare('UPDATE print_jobs SET timelapse_path = ? WHERE num_ref = ?').run(path, numRef);
  }

  markJobNotified(numRef, now = Date.now()) {
    this.db.prepare('UPDATE print_jobs SET notified_at = ? WHERE num_ref = ?').run(now, numRef);
  }

  // ── Cotizaciones a la medida ────────────────────────────────────────────────────

  insertCotizacion({ ghostyRef, descripcion, altoCm, unColor, now = Date.now() }) {
    const id = randomBytes(4).toString('hex');
    this.db
      .prepare('INSERT INTO cotizaciones (id, ghosty_ref, descripcion, alto_cm, un_color, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, ghostyRef, descripcion, altoCm ?? null, unColor ? 1 : 0, now);
    return id;
  }

  cotizacionesTodas() {
    return this.db.prepare('SELECT * FROM cotizaciones ORDER BY created_at DESC').all();
  }

  cotizacionesAbiertas() {
    return this.db.prepare("SELECT * FROM cotizaciones WHERE estado NOT IN ('enviada', 'descartada') ORDER BY created_at DESC").all();
  }

  /** Cuántas sin responder tiene una conversación desde `desde`. */
  cotizacionesRecientes(ghostyRef, desde) {
    return this.db
      .prepare("SELECT COUNT(*) AS n FROM cotizaciones WHERE ghosty_ref = ? AND created_at >= ? AND estado NOT IN ('enviada', 'descartada')")
      .get(ghostyRef, desde).n;
  }

  actualizarCotizacion(id, cambios) {
    const columnas = Object.keys(cambios).filter((c) => ['estado', 'alto_cm', 'un_color', 'resultado', 'error', 'precio'].includes(c));
    this.db
      .prepare(`UPDATE cotizaciones SET ${columnas.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...columnas.map((c) => cambios[c]), id);
  }

  close() {
    this.db.close();
  }
}

let store;
export function peyDb() {
  const path = process.env.PEY_DB || '.data/pey.db';
  return (store ??= new PeyDb(path === ':memory:' ? path : resolve(path)));
}
