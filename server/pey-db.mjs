import { DatabaseSync } from 'node:sqlite';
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
    `);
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

  deleteOrder(orderId) {
    this.db.prepare("DELETE FROM pey_orders WHERE order_id = ? AND status = 'pending'").run(orderId);
  }

  order(orderId) {
    return this.db.prepare('SELECT * FROM pey_orders WHERE order_id = ?').get(orderId);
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
      this.recordWebhook(webhookId, changed ? 'pagado' : 'repetido', now);
      this.db.exec('COMMIT');
      return changed === 1;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
