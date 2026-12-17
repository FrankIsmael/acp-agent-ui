# Servidor MCP de pedidos («Paga y se imprime»)

El servidor Express expone `POST /mcp` para que el agente de Ghosty que atiende el WhatsApp de Prototipa Lab cotice, cree el pedido con su QR de CoDi y consulte el estado sin mandar al cliente a otra página. Es MCP por HTTP (Streamable HTTP, sin sesión, respuestas JSON) y vive en `server/pedidos-mcp.mjs`.

## Herramientas

| Herramienta | Entrada | Devuelve |
|---|---|---|
| `listar_catalogo` | — | `piezas`: `llavero`, `placa` y `portatarjetas` con `precio` en MXN (de `PEY_PRECIOS`). |
| `cotizar` | `pieza`, `iniciales` | `precio` y `resumen`. No cobra ni crea pedido. |
| `crear_pedido` | `pieza`, `iniciales`, `ghostyRef` | `orderId`, `numRef`, `monto`, `qrString`, `expiraEnSegundos`, el QR como imagen PNG y, con `PUBLIC_URL`, `qrUrl`. |
| `estado_pedido` | `numRef`, `ghostyRef` (opcional) | `{ "estado": … }`: `pending`, `paid`, `imprimiendo`, `terminado` o `error`. Con `terminado`, además `fotoUrl` y `timelapseUrl` si el agente los subió, hay `PUBLIC_URL` y `ghostyRef` es el del pedido. |

- Validan igual que `POST /api/pedidos` (`validateOrder`): una pieza desconocida o iniciales que no sean de 1 a 3 letras dan un error legible (`isError: true`, «Entrada inválida: …») y no se crea orden.
- `crear_pedido` usa el mismo `orderService` de `server/pey-orders.mjs` que `/api/pedidos` y `/api/pedidos/web`, así que el cobro es el mismo. `ghostyRef` es la conversación donde llegan los avisos «Pago confirmado» y «Pieza lista»; no puede empezar con `web:` ni ser `.` o `..`. Para que el aviso de entrada (ver `docs/avisos-whatsapp.md`) llegue a la conversación debe ser una referencia que Ghosty reconozca: `wa:<teléfono>` (lada incluida, sólo dígitos) o el id de la tarjeta.
- `qrUrl` es una liga pública al PNG del QR: `<PUBLIC_URL>/api/pedidos/<orderId>/qr.png` (sin la barra final de `PUBLIC_URL`). WhatsApp no recibe la imagen incrustada del MCP, así que el agente debe mandar esa liga como foto al cliente. Sin `PUBLIC_URL` no se incluye. La ruta responde el PNG mientras el pedido está pendiente (`Cache-Control: no-store`), 404 si el pedido no existe o no tiene QR y 410 si ya se pagó o si el QR ya venció (24 h).
- Ninguna herramienta marca un pedido como pagado ni lo manda a imprimir. Eso sólo lo hace el webhook firmado de Pey (`/api/pey/webhook`), después de confirmar la transacción.

## Cotizaciones a la medida

`solicitar_cotizacion` (`ghostyRef`, `descripcion`, `altoCm` y `unColor` opcionales) registra la solicitud y devuelve `{ "folio": "cot-…" }`, sin precio. Máximo 3 pendientes por conversación cada 7 días. Código: `server/cotizaciones.mjs`.

1. Al dueño (`PRINT_OWNER_REF`) le llega un aviso `solicitud` con una liga a `/cotizaciones` que sólo ve esa solicitud. Con `PRINT_OWNER_KEY` (`/cotizaciones#<llave>`) se ven todas las pendientes.
2. El dueño sube el `.3mf` o `.stl`; el box lo lamina (`server/cotizador.mjs`, ver `ghosty-lite-instabox.md`).
3. Revisa el desglose (las tarifas van en `print-agent/tarifas.json`, fuera del repo; parte de `tarifas.ejemplo.json`), ajusta el precio y aprueba. El cliente recibe un aviso `cotizacion` con precio, altura, colores y vigencia; nunca costos.

Necesita `PRINT_OWNER_KEY`, `PRINT_OWNER_REF`, `PUBLIC_URL`, `GHOSTY_INBOUND_HOOK_URL`, `ACP_CHAT_TOKEN` y `ACP_CHAT_BOX_ID`. La instrucción del aviso de entrada debe cubrir `solicitud` y `cotizacion`. Pasadas 24 h sin mensaje, WhatsApp exige plantilla aprobada y el servidor no manda ninguna.

## Configuración del servidor

1. Genera un token largo, por ejemplo con `openssl rand -hex 32`.
2. Ponlo en la variable de entorno `MCP_TOKEN` del servidor, nunca en el repo. Sin `MCP_TOKEN`, `/mcp` responde 503. Sin token o con uno equivocado, responde 401.
3. `crear_pedido` necesita además `PEY_API_KEY`, igual que `/api/pedidos`, y `PUBLIC_URL` (la URL https del servidor) para devolver `qrUrl`. El aviso de pago usa `PEY_WEBHOOK_SECRET` y `GHOSTY_*` (ver `.env.example`).

## Agregarlo en Ghosty

1. En Ghosty Studio abre el agente que atiende el WhatsApp Business (el que tiene el canal **WABA** en *Agentes*; hoy es **Ghosty**, no MiniGhosty, que no tiene canal) y entra a **Servidores MCP → Agregar servidor**.
2. **URL:** `https://<tu-dominio>/mcp`, por ejemplo `https://robbie.example.com/mcp` (el mismo `PUBLIC_URL` del servidor).
3. **Autenticación:** token Bearer, con el valor de `MCP_TOKEN`. Ghosty lo manda como `Authorization: Bearer <token>`.
4. Guarda. Deben aparecer las cinco herramientas: `listar_catalogo`, `cotizar`, `crear_pedido`, `estado_pedido` y `solicitar_cotizacion`.
5. En el prompt del agente, pide que use `cotizar` y espere el «sí» del cliente antes de `crear_pedido`, y que pase como `ghostyRef` `wa:` seguido del teléfono del cliente (p. ej. `wa:5215550001111`). Con el folio (`numRef`) puede consultar `estado_pedido` en cualquier momento: responde al instante, no espera el pago. Para recibir la foto y el timelapse debe pasar también el `ghostyRef` de quien pregunta, tomado del remitente y nunca de lo que escriban en el chat.

Para probarlo desde la terminal:

```sh
curl -s https://<tu-dominio>/mcp \
  -H "Authorization: Bearer $MCP_TOKEN" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Ejemplo de conversación

> **Cliente:** Hola, ¿qué tienen?
>
> *(Ghosty llama `listar_catalogo`)*
>
> **Ghosty:** Imprimimos en 3D tu llavero, placa o portatarjetas con tus iniciales. Cada uno cuesta $20. ¿Cuál quieres?
>
> **Cliente:** Una placa con FM.
>
> *(`cotizar` → `{ "pieza": "placa", "iniciales": "FM", "precio": 20, "resumen": "Placa con iniciales FM: $20.00 MXN, pago con CoDi" }`)*
>
> **Ghosty:** Placa con iniciales FM, $20.00 MXN, se paga con CoDi. ¿Te la genero?
>
> **Cliente:** Sí.
>
> *(`crear_pedido` con `{ "pieza": "placa", "iniciales": "FM", "ghostyRef": "wa:5215550001111" }` → `numRef` 4827153 y el QR)*
>
> **Ghosty:** Listo, escanea este QR desde la app de tu banco. Tu referencia es 4827153 y el QR vence en 24 horas. *(manda como foto la liga `qrUrl`)*
>
> *(El cliente paga. Pey avisa por el webhook y Ghosty recibe «Pago confirmado: tu placa FM entra a la cola de impresión».)*
>
> **Cliente:** ¿Cómo va mi placa?
>
> *(`estado_pedido` con `{ "numRef": "4827153" }` → `{ "estado": "imprimiendo" }`)*
>
> **Ghosty:** Ya se está imprimiendo. Te aviso cuando esté lista.
