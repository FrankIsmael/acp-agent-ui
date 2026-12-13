import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import express from 'express';
import QRCode from 'qrcode';

// Cobro CoDi con Pey: el agente de Ghosty pide un QR por pedido (POST /api/pedidos), Pey avisa
// del pago con un webhook firmado (Standard Webhooks) y, ya confirmado con GET /transaction/:id,
// la orden queda pagada UNA vez y el cliente recibe el aviso en Ghosty.

export const PIEZAS = ['llavero', 'placa', 'portatarjetas'];
const INICIALES = /^[A-Z]{1,3}$/;
const PEY_API = 'https://api.pey.mx';
// El QR vive 24 h para que el cliente pague cuando pueda. Pey deja pagar el mismo QR varias
// veces mientras no expire: markPaid sólo acepta el primer pago (un aviso, un trabajo de
// impresión) y cualquier otro queda como 'pago_extra' en el log para revisar la devolución.
const QR_EXPIRATION_S = 86400; // 24 h
const WEBHOOK_TOLERANCE_S = 5 * 60;
// Precio de demo del hackatón ($20 por pieza) en centavos; después se cambia con PEY_PRECIOS (JSON en pesos).
const DEFAULT_PRICES_CENTS = { llavero: 2000, placa: 2000, portatarjetas: 2000 };
// Pedidos de la página web: su ghostyRef es `web:<orderId>` y no se avisan en Ghosty.
export const WEB_REF = 'web:';
export const isWebRef = (ref) => typeof ref === 'string' && ref.startsWith(WEB_REF);
// 5 pedidos web por IP cada 10 minutos.
export const WEB_LIMIT = { max: 5, windowMs: 10 * 60 * 1000 };
const PEDIDO_HTML = readFileSync(new URL('./pedido.html', import.meta.url), 'utf8');

/** Valida y normaliza un pedido. Devuelve { ok, value } o { ok: false, error }. */
export function validateOrder(body) {
  const input = body && typeof body === 'object' ? body : {};
  const pieza = typeof input.pieza === 'string' ? input.pieza.trim().toLowerCase() : '';
  if (!PIEZAS.includes(pieza)) return { ok: false, error: `pieza debe ser ${PIEZAS.join('|')}` };
  const iniciales = typeof input.iniciales === 'string' ? input.iniciales.trim().toUpperCase() : '';
  if (!INICIALES.test(iniciales)) return { ok: false, error: 'iniciales: de 1 a 3 letras A-Z' };
  const ghostyRef = typeof input.ghostyRef === 'string' ? input.ghostyRef.trim() : '';
  if (!ghostyRef || ghostyRef.length > 200) return { ok: false, error: 'ghostyRef es obligatorio' };
  // «.» y «..» no identifican una conversación y fetch los resolvería en la URL del aviso.
  if (ghostyRef === '.' || ghostyRef === '..') return { ok: false, error: 'ghostyRef inválido' };
  return { ok: true, value: { pieza, iniciales, ghostyRef } };
}

export function pricesFromEnv(raw = process.env.PEY_PRECIOS, log = console) {
  if (!raw) return { ...DEFAULT_PRICES_CENTS };
  let pesos;
  try {
    pesos = JSON.parse(raw);
  } catch {
    log.warn('[pey] PEY_PRECIOS no es JSON válido: se usan los precios por defecto');
    return { ...DEFAULT_PRICES_CENTS };
  }
  if (!pesos || typeof pesos !== 'object' || Array.isArray(pesos)) {
    log.warn('[pey] PEY_PRECIOS debe ser un objeto JSON: se usan los precios por defecto');
    return { ...DEFAULT_PRICES_CENTS };
  }
  const prices = { ...DEFAULT_PRICES_CENTS };
  for (const pieza of PIEZAS) {
    if (pesos[pieza] === undefined) continue;
    const cents = Math.round(Number(pesos[pieza]) * 100);
    if (Number.isFinite(cents) && cents > 0) prices[pieza] = cents;
    else log.warn(`[pey] PEY_PRECIOS.${pieza} inválido: se usa el precio por defecto`);
  }
  return prices;
}

/** Compara en tiempo constante (los digests igualan el largo). */
export function safeEqual(a, b) {
  const da = createHash('sha256').update(String(a)).digest();
  const db = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(da, db) && String(a).length === String(b).length;
}

export function bearerOk(header, token) {
  if (!token || typeof header !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return Boolean(match) && safeEqual(match[1], token);
}

/** numRef aleatorio de 7 dígitos que no use otro pedido pendiente. */
export function newNumRef(isPending, tries = 20) {
  for (let i = 0; i < tries; i++) {
    const numRef = String(randomInt(1_000_000, 10_000_000));
    if (!isPending(numRef)) return numRef;
  }
  throw new Error('no hay numRef libre');
}

/**
 * Firma Standard Webhooks: base64(HMAC-SHA256(`${id}.${ts}.${body}`)) con el secreto
 * `whsec_<base64>`; `webhook-signature` trae una o varias `v1,<firma>` separadas por espacio.
 */
export function signWebhook(secret, id, timestamp, body) {
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  return createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
}

export function verifyWebhook(secret, headers, rawBody, nowS = Math.floor(Date.now() / 1000)) {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (!secret || !id || !timestamp || !signatures) return false;
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowS - Number(timestamp)) > WEBHOOK_TOLERANCE_S) return false;
  const expected = Buffer.from(signWebhook(secret, id, timestamp, rawBody));
  return String(signatures)
    .split(' ')
    .some((entry) => {
      const [version, signature] = entry.split(',');
      if (version !== 'v1' || !signature) return false;
      const given = Buffer.from(signature);
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
}

export function concept(pieza, iniciales) {
  return `Ghosty ${pieza} ${iniciales}`.slice(0, 40);
}

export function paidMessage(order) {
  return `Pago confirmado: tu ${order.pieza} ${order.iniciales} entra a la cola de impresión`;
}

/** Cliente mínimo de la API de Pey. */
export function peyClient({ apiKey, fetchImpl = fetch, baseUrl = PEY_API }) {
  const call = async (method, path, body) => {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Pey ${method} ${path}: ${response.status} ${data?.error?.type ?? ''}`.trim());
    return data;
  };
  return {
    createQr: (body) => call('POST', '/codi/qr', body),
    getTransaction: (id) => call('GET', `/transaction/${encodeURIComponent(id)}`),
  };
}

/**
 * Aviso al cliente en Ghosty: un turno de partner a su conversación (`groupId` = ghostyRef).
 * En producción firma con la llave de partner; en la vista previa usa GHOSTY_PREVIEW_TOKEN.
 */
export function ghostyNotifier({
  url = process.env.GHOSTY_NOTIFY_URL || 'https://www.ghosty.studio/api/v2/partner/turns',
  keyId = process.env.GHOSTY_PARTNER_KEY,
  secret = process.env.GHOSTY_PARTNER_KEY_SECRET,
  previewToken = process.env.GHOSTY_PREVIEW_TOKEN,
  externalId = process.env.GHOSTY_TENANT_ID || 'pey',
  fetchImpl = fetch,
} = {}) {
  return async ({ ghostyRef, text }) => {
    const raw = JSON.stringify({ externalId, groupId: ghostyRef, text });
    const ts = String(Math.floor(Date.now() / 1000));
    // Vista previa de Ghosty: sin llave de partner, la caja trae su propia identidad.
    const token = !keyId && previewToken;
    if (!token && !(keyId && secret)) throw new Error('falta GHOSTY_PARTNER_KEY para avisar en Ghosty');
    const auth = token
      ? { Authorization: `Bearer ${token}` }
      : {
          'X-Ghosty-Key': keyId,
          'X-Ghosty-Ts': ts,
          'X-Ghosty-Sig': createHmac('sha256', secret).update(`${ts}.${keyId}.${raw}`).digest('hex'),
        };
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: raw,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Ghosty respondió ${response.status}`);
  };
}

/**
 * Límite por IP en ventana deslizante (en memoria: basta con una sola instancia). Responde 429
 * con Retry-After al pasarse; cuenta también los intentos inválidos.
 */
export function ipRateLimit({ max, windowMs, now = () => Date.now() }) {
  const hits = new Map();
  return (req, res, next) => {
    const t = now();
    const ip = req.ip ?? req.socket?.remoteAddress ?? '';
    const recent = (hits.get(ip) ?? []).filter((at) => t - at < windowMs);
    if (recent.length >= max) {
      hits.set(ip, recent);
      res.set('Retry-After', String(Math.ceil((recent[0] + windowMs - t) / 1000)));
      return res.status(429).json({ error: 'demasiados pedidos, intenta en unos minutos' });
    }
    recent.push(t);
    hits.set(ip, recent);
    // Se barren las IPs sin intentos recientes para que el mapa no crezca sin fin.
    if (hits.size > 10_000) for (const [key, list] of hits) if (!list.some((at) => t - at < windowMs)) hits.delete(key);
    next();
  };
}

/**
 * Crea pedidos: valida antes (validateOrder), aparta el numRef, pide el QR a Pey y lo dibuja si
 * hace falta. Lo usan POST /api/pedidos, POST /api/pedidos/web y la herramienta MCP crear_pedido.
 */
export function orderService({
  db,
  pey,
  log = console,
  prices = pricesFromEnv(undefined, log),
  renderQr = (qrString) => QRCode.toDataURL(qrString, { errorCorrectionLevel: 'M' }),
}) {
  // Crea el pedido en la base y pide su QR a Pey: 201 con el QR o 502.
  async function create({ pieza, iniciales, ghostyRef }, orderId = randomUUID()) {
    const numRef = newNumRef((ref) => db().numRefTaken(ref));
    const amountCents = prices[pieza];
    // Se guarda antes de pedir el QR para que el numRef quede apartado.
    db().insertOrder({ orderId, numRef, amountCents, pieza, iniciales, ghostyRef });
    let qr;
    try {
      qr = await pey.createQr({
        amount: amountCents / 100,
        concept: concept(pieza, iniciales),
        numRef,
        expiration: QR_EXPIRATION_S,
        generateImage: true,
        metadata: { orderId, pieza, iniciales },
      });
    } catch (error) {
      db().deleteOrder(orderId);
      log.error(`[pey] no se creó el QR del pedido ${orderId}: ${error.message}`);
      return { status: 502, body: { error: 'Pey no generó el QR' } };
    }
    if (qr.id) db().setCodiQrId(orderId, qr.id);
    if (qr.qrString) db().setQrString(orderId, qr.qrString);
    // Pey puede devolver qrImage null aunque el QR exista: se dibuja desde qrString.
    // El QR ya está vivo en Pey, así que un fallo al dibujarlo no tumba el pedido: se
    // responde con qrString para que el agente lo pueda mostrar.
    let qrImage = qr.qrImage ? `data:image/png;base64,${qr.qrImage}` : null;
    if (!qrImage && qr.qrString) {
      try {
        qrImage = await renderQr(qr.qrString);
      } catch (error) {
        log.error(`[pey] no se dibujó el QR del pedido ${orderId}: ${error.message}`);
      }
    }
    return {
      status: 201,
      body: {
        orderId,
        numRef,
        amount: amountCents / 100,
        qrImage,
        qrString: qr.qrString ?? null,
        expiresIn: QR_EXPIRATION_S,
      },
    };
  }

  return { create, prices };
}

/**
 * Rutas de cobro: POST /api/pedidos (agente, con token), POST /api/pedidos/web y la página
 * /pedido (públicas), GET /api/pedidos/:orderId/estado, GET /api/pedidos/:orderId/qr.png y POST /api/pey/webhook (también
 * /webhooks/pey, la URL ya registrada en Pey).
 */
export function peyRouter({
  db,
  pey,
  notify,
  pedidosToken = process.env.PEDIDOS_TOKEN,
  webhookSecret = process.env.PEY_WEBHOOK_SECRET,
  log = console,
  prices = pricesFromEnv(undefined, log),
  renderQr = (qrString) => QRCode.toDataURL(qrString, { errorCorrectionLevel: 'M' }),
  nowS = () => Math.floor(Date.now() / 1000),
  nowMs = () => Date.now(),
  webLimit = WEB_LIMIT,
}) {
  const router = express.Router();

  const orders = orderService({ db, pey, prices, renderQr, log });
  const createOrder = async (res, value, orderId) => {
    const { status, body } = await orders.create(value, orderId);
    res.status(status).json(body);
  };

  router.post('/api/pedidos', express.json({ limit: '10kb' }), async (req, res) => {
    if (!pedidosToken || !pey) return res.status(503).json({ error: 'cobro no configurado' });
    if (!bearerOk(req.get('authorization'), pedidosToken)) return res.status(401).json({ error: 'token inválido' });
    const parsed = validateOrder(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    // El prefijo web: es de los pedidos de la página; sirve para no avisar en Ghosty.
    if (isWebRef(parsed.value.ghostyRef)) return res.status(400).json({ error: 'ghostyRef no puede empezar con web:' });
    await createOrder(res, parsed.value);
  });

  // Pedido desde la página /pedido (respaldo si WhatsApp está caído): público, sin token,
  // con límite por IP y sin aviso a Ghosty (el cliente ve el pago en la propia página).
  const limited = ipRateLimit({ max: webLimit.max, windowMs: webLimit.windowMs, now: nowMs });
  router.post('/api/pedidos/web', limited, express.json({ limit: '10kb' }), async (req, res) => {
    if (!pey) return res.status(503).json({ error: 'cobro no configurado' });
    const orderId = randomUUID();
    const input = req.body && typeof req.body === 'object' ? req.body : {};
    const parsed = validateOrder({ pieza: input.pieza, iniciales: input.iniciales, ghostyRef: `${WEB_REF}${orderId}` });
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    await createOrder(res, parsed.value, orderId);
  });

  // Sólo el estado (pending | paid): la página lo consulta para saber cuándo llegó el pago.
  router.get('/api/pedidos/:orderId/estado', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const order = db().order(req.params.orderId);
    if (!order) return res.status(404).json({ error: 'pedido no encontrado' });
    res.json({ status: order.status });
  });

  // PNG del QR de un pedido pendiente, por liga pública (qrUrl de crear_pedido): WhatsApp no
  // recibe la imagen incrustada del MCP, pero sí una foto por URL. Ya pagado o vencido (24 h) no se sirve (410).
  router.get('/api/pedidos/:orderId/qr.png', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const order = db().order(req.params.orderId);
    if (!order?.qr_string) return res.status(404).json({ error: 'QR no encontrado' });
    if (order.status !== 'pending') return res.status(410).json({ error: 'el pedido ya no está pendiente' });
    if (nowMs() - order.created_at > QR_EXPIRATION_S * 1000) return res.status(410).json({ error: 'el QR ya venció' });
    let png;
    try {
      const match = String(await renderQr(order.qr_string)).match(/^data:image\/png;base64,(.+)$/);
      if (!match) throw new Error('renderQr no devolvió un PNG');
      png = Buffer.from(match[1], 'base64');
    } catch (error) {
      log.error(`[pey] no se dibujó el QR del pedido ${order.order_id}: ${error.message}`);
      return res.status(500).json({ error: 'no se pudo dibujar el QR' });
    }
    res.type('image/png').send(png);
  });

  router.get('/pedido', (_req, res) => {
    res.set('Cache-Control', 'no-cache').type('html').send(PEDIDO_HTML);
  });

  router.post(['/api/pey/webhook', '/webhooks/pey'], express.raw({ type: '*/*', limit: '64kb' }), async (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!verifyWebhook(webhookSecret, req.headers, rawBody, nowS())) {
      return res.status(401).json({ error: 'firma inválida' });
    }
    const webhookId = String(req.headers['webhook-id']);
    const previous = db().webhookResult(webhookId);
    // Sólo se reintenta lo que Pey todavía no confirmaba; lo demás ya se atendió.
    if (previous && previous !== 'sin_confirmar') return res.json({ ok: true, duplicado: true });

    let event;
    try {
      event = JSON.parse(rawBody);
    } catch {
      db().recordWebhook(webhookId, 'json_invalido');
      return res.status(400).json({ error: 'json inválido' });
    }
    if (event.type !== 'codi.qr.payment_received' || !event.transactionId) {
      db().recordWebhook(webhookId, 'ignorado');
      return res.json({ ok: true, ignorado: true });
    }
    const order = db().orderForPayment({ codiQrId: event.codiQrId, numRef: event.numRef });
    if (!order) {
      db().recordWebhook(webhookId, 'sin_pedido');
      log.warn(`[pey] pago ${event.transactionId} sin pedido (numRef ${event.numRef})`);
      return res.json({ ok: true, sinPedido: true });
    }

    // El webhook no basta: se confirma con Pey que la transacción está PAID y cubre el monto.
    let transaction;
    try {
      transaction = await pey.getTransaction(event.transactionId);
    } catch (error) {
      // Sin respuesta de Pey no se registra el webhook: un 5xx hace que Pey lo reintente.
      log.warn(`[pey] no se pudo confirmar ${event.transactionId}: ${error.message}`);
      return res.status(502).json({ error: 'no se pudo confirmar el pago con Pey' });
    }
    // Si Pey trae la referencia o el QR de la transacción, tienen que ser los del pedido.
    const ajena =
      (transaction?.numRef != null && String(transaction.numRef) !== order.num_ref) ||
      (transaction?.codiQrId != null && order.codi_qr_id != null && transaction.codiQrId !== order.codi_qr_id);
    if (ajena) {
      db().recordWebhook(webhookId, 'no_coincide');
      log.warn(`[pey] transacción ${event.transactionId} no es del pedido ${order.order_id}: sigue pendiente`);
      return res.json({ ok: true, confirmado: false });
    }
    const coversAmount = Math.round(Number(transaction?.amount) * 100) >= order.amount_cents;
    if (transaction?.status !== 'PAID' || !coversAmount) {
      // Queda 'sin_confirmar' (reintentable) y se responde 503 para que Pey vuelva a avisar y se reconsulte.
      db().recordWebhook(webhookId, 'sin_confirmar');
      log.warn(
        `[pey] pedido ${order.order_id} sigue pendiente: transacción ${event.transactionId} ${transaction?.status ?? 'sin respuesta'}${transaction && !coversAmount ? ' (monto menor)' : ''}`,
      );
      return res.status(503).json({ ok: false, confirmado: false });
    }

    const first = db().markPaid({ orderId: order.order_id, transactionId: event.transactionId, webhookId });
    const pagadaCon = first ? event.transactionId : db().order(order.order_id).transaction_id;
    if (pagadaCon !== event.transactionId) {
      // Otro pago al mismo QR: el dinero llegó, pero el pedido ya estaba pagado. Hay que revisarlo a mano.
      db().recordWebhook(webhookId, 'pago_extra');
      log.warn(
        `[pey] pago extra: transacción ${event.transactionId} al pedido ${order.order_id}, ya pagado con ${pagadaCon}; revisar devolución`,
      );
    }
    if (first) {
      log.log?.(`[pey] pedido ${order.order_id} pagado (folio ${order.num_ref}, transacción ${event.transactionId}); trabajo de impresión en cola`);
    }
    // Los pedidos de la página web ven el pago en la propia página: no se avisan en Ghosty.
    // El aviso corre en segundo plano: Pey recibe su respuesta sin esperar el turno del agente.
    if (first && !isWebRef(order.ghosty_ref)) {
      const aviso = { tipo: 'pagado', folio: order.num_ref, pieza: order.pieza };
      Promise.resolve()
        .then(() => notify({ ghostyRef: order.ghosty_ref, text: paidMessage(order), aviso }))
        .then(
          () => log.log?.(`[pey] aviso «Pago confirmado» enviado en Ghosty para el pedido ${order.order_id}`),
          (error) => log.error(`[pey] pedido ${order.order_id} pagado, pero no se avisó en Ghosty: ${error.message}`),
        );
    }
    res.json({ ok: true, pagado: true, duplicado: !first });
  });

  return router;
}
