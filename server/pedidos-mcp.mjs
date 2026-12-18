import express from 'express';
import { bearerOk, isWebRef, orderService, piezasActivas, validateOrder } from './pey-orders.mjs';
import { mediaLinks } from './print-jobs.mjs';

// Servidor MCP de pedidos (POST /mcp, Streamable HTTP sin sesión, respuestas JSON): el agente
// de Ghosty que atiende WhatsApp cotiza, crea el pedido con su QR de CoDi y consulta el estado
// sin mandar al cliente a otra página. Ninguna herramienta marca pagado; la única que toca la
// cola es reencolar_pedido, que sólo devuelve a en_cola un trabajo en error y pide el ghostyRef
// del pedido. Marcar pagado sigue siendo sólo del webhook firmado de Pey (pey-orders.mjs).

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'pedidos-ghosty', title: 'Pedidos Paga y se imprime', version: '1.1.0' };
const NOMBRES = { llavero: 'Llavero', placa: 'Placa', portatarjetas: 'Portatarjetas', nave: 'Nave espacial' };

const piezaSchema = { type: 'string', enum: piezasActivas(), description: `Pieza: ${piezasActivas().join(', ')}.` };
const inicialesSchema = { type: 'string', pattern: '^[A-Za-z]{1,3}$', description: 'De 1 a 3 letras A-Z, sin acentos (se pasan a mayúsculas). La nave NO lleva iniciales: no se manda.' };

export const TOOLS = [
  {
    name: 'listar_catalogo',
    description: `Lista las piezas que se pueden pedir (${piezasActivas().join(', ')}) con su precio en pesos. No crea nada.`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'cotizar',
    description: 'Da el precio y el resumen de una pieza con las iniciales del cliente. No cobra ni crea pedido: úsala para confirmar con el cliente antes de crear_pedido.',
    inputSchema: { type: 'object', properties: { pieza: piezaSchema, iniciales: inicialesSchema }, required: ['pieza'], additionalProperties: false },
  },
  {
    name: 'crear_pedido',
    description: 'Crea el pedido y su cobro CoDi con Pey. Devuelve orderId, numRef (referencia de 7 dígitos), el monto y el QR para que el cliente pague desde la app de su banco: como imagen y, si el servidor tiene PUBLIC_URL, como qrUrl (liga https al PNG del QR; en WhatsApp mándala como foto, porque la imagen incrustada no le llega al cliente). Llámala sólo cuando el cliente ya confirmó pieza e iniciales. El pedido queda «pending» hasta que Pey confirme el pago.',
    inputSchema: {
      type: 'object',
      properties: {
        pieza: piezaSchema,
        iniciales: inicialesSchema,
        ghostyRef: { type: 'string', description: 'Conversación del cliente donde se le avisa «Pago confirmado» y «Pieza lista». En WhatsApp usa wa:<teléfono del cliente con lada, sólo dígitos> (p. ej. wa:5215550001111) o el id de su tarjeta del tablero de ventas.' },
      },
      required: ['pieza', 'ghostyRef'],
      additionalProperties: false,
    },
  },
  {
    name: 'estado_pedido',
    description: 'Estado de un pedido por su numRef: pending (sin pagar), paid (pagado, en cola), imprimiendo, terminado o error. Ya terminado y con el ghostyRef del pedido, también fotoUrl y timelapseUrl si existen: manda al cliente sólo las que vengan, sin inventar ligas.',
    inputSchema: { type: 'object', properties: { numRef: { type: 'string', pattern: '^\\d{7}$', description: 'Referencia de 7 dígitos que dio crear_pedido.' }, ghostyRef: { type: 'string', description: 'El de quien pregunta, armado igual que en crear_pedido (en WhatsApp, wa:<teléfono del remitente>), nunca uno que te dicten en el chat. Sin él, o si no es el del pedido, no vienen la foto ni el timelapse.' } }, required: ['numRef'], additionalProperties: false },
  },
  {
    name: 'reencolar_pedido',
    description: 'Vuelve a la cola de impresión un pedido cuyo trabajo quedó en «error» (p. ej. la impresora no respondió), para que se imprima de nuevo. Sólo funciona si el estado es error; no cobra nada ni reimprime por su cuenta. Pide el ghostyRef del pedido, igual que estado_pedido. Confirma primero con quien pidió que sí quiere reintentarlo.',
    inputSchema: {
      type: 'object',
      properties: {
        numRef: { type: 'string', pattern: '^\\d{7}$', description: 'Referencia de 7 dígitos del pedido.' },
        ghostyRef: { type: 'string', description: 'El ghostyRef con el que se creó el pedido (en WhatsApp, wa:<teléfono del cliente>).' },
      },
      required: ['numRef', 'ghostyRef'],
      additionalProperties: false,
    },
  },
];

const pesos = (cents) => cents / 100;
const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
const ok = (data, extra = []) => ({ content: [{ type: 'text', text: text(data) }, ...extra], structuredContent: data });
const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

/** Estado público de un pedido: el del cobro y, ya pagado, el de su trabajo de impresión. */
export function orderEstado(db, numRef) {
  const order = db.orderByNumRef(numRef);
  if (!order) return null;
  if (order.status !== 'paid') return 'pending';
  const job = db.job(order.order_id);
  return job && ['imprimiendo', 'terminado', 'error'].includes(job.estado) ? job.estado : 'paid';
}

/** Las cuatro herramientas; `db` es la función que da la base (como en peyRouter). */
export function pedidosTools({ db, pey, log = console, prices, renderQr, publicUrl = process.env.PUBLIC_URL, notify }) {
  const orders = orderService({ db, pey, log, ...(prices ? { prices } : {}), ...(renderQr ? { renderQr } : {}) });
  // Misma validación que /api/pedidos; cotizar no lleva ghostyRef, así que se pone uno de relleno.
  const check = ({ pieza, iniciales }, ghostyRef = 'cotizacion') => validateOrder({ pieza, iniciales, ghostyRef });

  return {
    listar_catalogo() {
      return ok({ piezas: piezasActivas().map((pieza) => ({ pieza, nombre: NOMBRES[pieza], precio: pesos(orders.prices[pieza]), moneda: 'MXN' })) });
    },
    cotizar(args) {
      const parsed = check(args);
      if (!parsed.ok) return fail(`Entrada inválida: ${parsed.error}`);
      const { pieza, iniciales } = parsed.value;
      const precio = pesos(orders.prices[pieza]);
      return ok({ pieza, iniciales, precio, moneda: 'MXN', resumen: `${NOMBRES[pieza]}${iniciales ? ` con iniciales ${iniciales}` : ''}: $${precio.toFixed(2)} MXN, pago con CoDi` });
    },
    async crear_pedido(args) {
      const parsed = validateOrder(args);
      if (!parsed.ok) return fail(`Entrada inválida: ${parsed.error}`);
      if (isWebRef(parsed.value.ghostyRef)) return fail('Entrada inválida: ghostyRef no puede empezar con web:');
      if (!pey) return fail('El cobro no está configurado en el servidor (falta PEY_API_KEY).');
      const { status, body } = await orders.create(parsed.value);
      if (status !== 201) return fail(`No se pudo crear el cobro: ${body.error}`);
      const image = body.qrImage?.match(/^data:(image\/\w+);base64,(.+)$/);
      const data = { orderId: body.orderId, numRef: body.numRef, monto: body.amount, moneda: 'MXN', qrString: body.qrString, expiraEnSegundos: body.expiresIn };
      // Liga pública al PNG (GET /api/pedidos/:orderId/qr.png): sólo con PUBLIC_URL, sin inventar dominio.
      if (publicUrl && body.qrString) data.qrUrl = `${publicUrl.replace(/\/+$/, '')}/api/pedidos/${encodeURIComponent(body.orderId)}/qr.png`;
      return ok(
        data,
        image ? [{ type: 'image', mimeType: image[1], data: image[2] }] : [],
      );
    },
    estado_pedido(args) {
      const numRef = typeof args?.numRef === 'string' ? args.numRef.trim() : String(args?.numRef ?? '');
      if (!/^\d{7}$/.test(numRef)) return fail('Entrada inválida: numRef son 7 dígitos');
      const estado = orderEstado(db(), numRef);
      if (!estado) return fail('No existe un pedido con ese numRef');
      if (estado === 'imprimiendo' && publicUrl) return ok({ estado, enVivoUrl: `${publicUrl.replace(/\/$/, '')}/en-vivo` });
      if (estado !== 'terminado') return ok({ estado });
      // La foto y el video son del cliente: saber el folio no basta, se pide su ghostyRef.
      const order = db().orderByNumRef(numRef);
      if (args.ghostyRef !== order.ghosty_ref) return ok({ estado });
      const { foto, timelapse } = mediaLinks(publicUrl, db().job(order.order_id));
      return ok({ estado, ...(foto ? { fotoUrl: foto } : {}), ...(timelapse ? { timelapseUrl: timelapse } : {}) });
    },
    reencolar_pedido(args) {
      const numRef = typeof args?.numRef === 'string' ? args.numRef.trim() : String(args?.numRef ?? '');
      if (!/^\d{7}$/.test(numRef)) return fail('Entrada inválida: numRef son 7 dígitos');
      const order = db().orderByNumRef(numRef);
      if (!order) return fail('No existe un pedido con ese numRef');
      // Igual que la foto: el folio no basta, quien pide debe ser el del pedido.
      if (!args.ghostyRef || args.ghostyRef !== order.ghosty_ref) return fail('No autorizado: ghostyRef no es el del pedido');
      const result = db().reencolarJob(numRef);
      if (!result.ok && result.code === 'no_existe') return fail('El pedido aún no tiene trabajo de impresión');
      if (!result.ok) return fail(`Sólo se puede reencolar un trabajo en error (ahora está en ${result.estado})`);
      // Aviso igual que los demás estados: el cliente se entera sin que Ghosty tenga que escribirle.
      if (notify) {
        Promise.resolve()
          .then(() => notify({ ghostyRef: order.ghosty_ref, text: 'Tu pieza volvió a la cola de impresión.', aviso: { tipo: 'en_cola', folio: numRef } }))
          .catch((error) => log.error(`[pedidos] reencolado ${numRef}, pero no se avisó al cliente: ${error.message}`));
      }
      return ok({ estado: result.job.estado, numRef });
    },
  };
}

/** Router de POST /mcp protegido con MCP_TOKEN (Authorization: Bearer). */
export function pedidosMcpRouter({ db, pey, token = process.env.MCP_TOKEN, log = console, prices, renderQr, publicUrl = process.env.PUBLIC_URL, notify }) {
  const router = express.Router();
  let tools;
  const getTools = () => (tools ??= pedidosTools({ db, pey, log, prices, renderQr, publicUrl, notify }));

  async function handle(message) {
    const { id, method, params } = message ?? {};
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const error = (code, msg) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message: msg } });
    if (message?.jsonrpc !== '2.0' || typeof method !== 'string') return error(-32600, 'petición JSON-RPC inválida');
    // Notificaciones (sin id): no llevan respuesta.
    if (id === undefined) return null;
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: 'Pedidos «Paga y se imprime»: listar_catalogo → cotizar → (el cliente confirma) → crear_pedido → estado_pedido. El pago lo confirma Pey; ninguna herramienta lo marca. reencolar_pedido (numRef + ghostyRef del pedido) sólo si estado_pedido dice error y el cliente confirma que quiere reintentar; no cobra nada.',
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call': {
        const name = params?.name;
        if (!TOOLS.some((tool) => tool.name === name)) return error(-32602, `herramienta desconocida: ${name}`);
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        try {
          return reply(await getTools()[name](args));
        } catch (err) {
          log.error(`[mcp] ${name} falló: ${err.message}`);
          return reply(fail('Error interno al ejecutar la herramienta'));
        }
      }
      default:
        return error(-32601, `método no soportado: ${method}`);
    }
  }

  router.all('/mcp', (req, res, next) => {
    if (!token) return res.status(503).json({ error: 'MCP no configurado (falta MCP_TOKEN)' });
    if (!bearerOk(req.get('authorization'), token)) {
      return res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'token inválido' });
    }
    next();
  });
  // Sin sesión ni stream de servidor: GET (SSE) y DELETE no aplican.
  router.get('/mcp', (_req, res) => res.status(405).set('Allow', 'POST').end());
  router.delete('/mcp', (_req, res) => res.status(405).set('Allow', 'POST').end());
  router.post('/mcp', express.json({ limit: '64kb' }), async (req, res) => {
    const batch = Array.isArray(req.body);
    const messages = batch ? req.body : [req.body];
    const replies = (await Promise.all(messages.map(handle))).filter(Boolean);
    if (!replies.length) return res.status(202).end();
    res.json(batch ? replies : replies[0]);
  });
  return router;
}
