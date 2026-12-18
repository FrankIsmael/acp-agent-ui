# Avisos al cliente en su WhatsApp (avisos de entrada)

Cuando Pey confirma un pago, cuando empieza a imprimir, y cuando termina (o falla) una impresión, el servidor llama a un **aviso de entrada** de Ghosty: una liga con llave, por agente. Ghosty despierta a tu agente en la **misma conversación de WhatsApp** del cliente y le escribe siguiendo la instrucción del aviso. Código: `server/ghosty-hook.mjs`.

Reemplaza al turno de partner (`/api/v2/partner/turns`, `GHOSTY_PARTNER_KEY*`) y al reply del tablero con OAuth2 (`GHOSTY_OAUTH_*`, `GHOSTY_AGENT_ID`, `GHOSTY_NOTIFY_MODE`): ya no hacen falta ni el client ID ni el refresh token.

## 1. Crear el aviso

En el agente: **Avanzado → Avisos de entrada → Abrir → Nuevo aviso**. Un solo aviso sirve para los cuatro estados (`paid`, `imprimiendo`, `terminado`, `error`) porque el servidor manda `status`; la instrucción dice qué hacer con cada uno:

- `paid`: «Avísale que su pago quedó confirmado y que su pedido entra a la cola; puede escribirte “¿cómo va?”».
- `imprimiendo`: «Avísale que ya están imprimiendo su pieza (folio) y mándale la liga `enVivoUrl` (la cámara en vivo de /en-vivo)». Sale una sola vez, cuando el agente de impresión reporta el arranque.
- `terminado`: «Avísale que su pieza está lista; si viene `photoUrl` mándala como imagen y comparte `trackingUrl`; mándale su recibo en PDF».
  - La foto va como **imagen suelta, no plantilla**, igual que el QR. Nunca con una plantilla que lleve imagen en el encabezado: Meta la rechaza si pesa más de 5 MB o no es JPG/PNG. El tope de la foto en el servidor es 5 MB (`server/print-jobs.mjs`).
  - Si la foto no se puede mandar, no digas que se mandó: anota «foto pendiente» en la tarjeta y pasa el caso a una persona. Sigue con el mensaje de «ya está listo», el timelapse y el recibo.
- `error`: «Dile con empatía que no pudimos imprimir, que su pago está registrado y que una persona lo revisa».
  - Nota: el agente puede reencolarlo con `reencolar_pedido` (sólo en `error` y tras confirmar con el cliente); el aviso no cambia.
- `en_cola`: lo manda el servidor al reencolar (`reencolar_pedido`), con `status: en_cola`. Dile que su pieza volvió a la cola de impresión, que no tiene que pagar otra vez y que le avisamos cuando esté lista. Sin pago de nuevo.
- `cama` (va a ti, el dueño, no al cliente): «La impresora terminó y espera. Manda la liga `confirmUrl` tal cual y pide retirar la pieza de la cama cuando haya enfriado. No digas que ya quedó confirmada».

Copia la liga y ponla como secreto del servidor en `GHOSTY_INBOUND_HOOK_URL` (nunca en el repo ni en logs).

## 2. Qué manda el servidor

`POST GHOSTY_INBOUND_HOOK_URL` con `Idempotency-Key: <numRef>-<status>` (p. ej. `4671765-paid`) y:

```json
{ "ghostyRef": "wa:5215550001111", "status": "paid", "numRef": "4671765" }
{ "ghostyRef": "wa:5215550001111", "status": "terminado", "numRef": "4671765", "photoUrl": "https://…", "trackingUrl": "https://…", "simulado": true }
```

- `ghostyRef` es el del pedido (`wa:<teléfono>` o el id de la tarjeta). No se manda el teléfono, el nombre ni las iniciales.
- `photoUrl` es la foto de la pieza y `trackingUrl` el timelapse; sólo van si existen. `simulado` sólo va con la impresión de demo.
- Con `PRINT_OWNER_REF`, además: `{ "ghostyRef": "<PRINT_OWNER_REF>", "status": "cama", "numRef": "cama-1a2b3c4d", "confirmUrl": "https://…/cama#t=…" }`, una vez por cada espera de la impresora.
- Los pedidos de la página (`web:…`) **no se llaman**: no hay chat al que escribir.
- La liga responde `202`. Un fallo de red, `429` o `5xx` se reintenta (hasta 3 intentos) con la **misma** `Idempotency-Key`, así el mensaje no sale dos veces. Otro `4xx` (liga mala, aviso apagado) no se reintenta.
- El aviso corre en segundo plano: el webhook de Pey y el reporte del agente de impresión responden sin esperarlo, y si falla sólo queda en el log (el pedido y el trabajo no cambian).

## 3. Variables de entorno

| Variable | Para qué |
|---|---|
| `GHOSTY_INBOUND_HOOK_URL` | La liga del aviso (secreto). Sin ella el aviso falla con un mensaje claro en el log. |

## Probar y vigilar

- Prueba primero con tu propio número: crea un pedido por WhatsApp, págalo y mira que llegue el mensaje.
- «Últimos avisos» en la misma pantalla muestra si salió (`delivered`); también `GET /api/v2/agents/<agentId>/events/<id>` con `Authorization: Bearer ghk_…`.
- Cada aviso gasta un turno del agente, con tope de 12 por conversación por hora.
- Pasadas 24 h sin mensaje del cliente WhatsApp no deja escribirle libremente: en el aviso elige una **plantilla aprobada** (el servidor puede mandar `template` y `templateParams` en el POST) o te llega una notificación «Aviso sin enviar». Hoy el servidor no manda plantilla.
- Si alguien del equipo atiende la conversación, el agente no escribe y al equipo le llega una notificación (se cambia con el switch del aviso).
- Si la liga se filtra, regenérala en Ghosty y cambia el secreto del servidor.

## Migración

`GHOSTY_NOTIFY_*`, `GHOSTY_TENANT_ID`, `GHOSTY_PARTNER_KEY*`, `GHOSTY_PREVIEW_TOKEN` (sólo para este aviso), `GHOSTY_AGENT_ID`, `GHOSTY_OAUTH_*` y `GHOSTY_API_URL` ya no se leen: bórralas del servidor. La tabla `ghosty_oauth` de `PEY_DB` ya no se crea ni se usa; en bases existentes queda vacía o con un refresh token viejo y se puede borrar (`DROP TABLE ghosty_oauth`). También conviene revocar el client OAuth si se llegó a crear.
