# Originalidad y uso de terceros

## Resumen y fecha de corte

El hackatón evalúa el trabajo del Periodo de Construcción. Este documento separa lo que ya existía antes del hackatón de lo que se hizo durante él, y declara las herramientas, servicios y dependencias usados, según la sección 9 de las reglas (hackatonmexico.com/reglas).

**Fecha de corte (inclusivo):** commit `d5b8677d2aad03988d07c14507f808b7cdb2df12` (2026-12-10 20:08 UTC, «chore: preparar el repo para ghosty-dev (puerta de evidencia)»). Todo commit de `main` desde ese commit, inclusive, es trabajo del Periodo; todo lo anterior es previo. Equipo: Prototipa Lab. Proyecto: «Paga y se imprime».

## Trabajo previo (antes del corte)

Existía antes del corte (último commit previo: `d5f399a`, 2026-11-26):

- La aplicación web del agente: chat, conexión ACP por WebSocket, tarjetas de herramientas y pensamiento, selector de modelo, historial de conversaciones y vista principal (`app/`, `server.js`, `scripts/`).
- Skills (`.agents/skills`), artifacts, permisos y extensiones de la vista principal.
- Interfaz derivada de goose Desktop (Apache-2.0). Ver `NOTICE`: `app/theme/theme-tokens.ts`, `app/app.css` y `app/components/ui/`.
- Material del taller **Sistemas Agénticos** (fixtergeek): `docs/spec1` a `spec6`, `ESTADO.md` y `legacy/` (ya eliminada; queda en el historial de git).
- Despliegue en Oracle (`deploy/oracle/`, `docs/oracle-deployment.md`).

**Origen de la base.** La app previa parte del repositorio `blissito/acp-agent-ui` (taller Sistemas Agénticos, de blissito/Fixter), que el README indica como punto de partida. **Declarado por el equipo:** tiene permiso verbal del autor de esa base para usarla y presentarla. Ese repositorio no incluye archivo `LICENSE` en su raíz, por lo que el permiso es el del autor y no el de una licencia publicada.

## Trabajo del Periodo de Construcción

Todo lo que entra a `main` desde el corte (historial de `main`, commits del 10 al 13 de diciembre de 2026):

- **Preparación del repo para la puerta de evidencia** (`ghosty-dev`, `.github/`, `AGENTS.md`): el propio commit de corte y el PR #4 (issue #3).
- **Cobro CoDi con Pey (issue #2, PR #5):** `POST /api/pedidos` con token, `numRef` de 7 dígitos, QR de Pey, webhook firmado e idempotente en `/webhooks/pey` y `/api/pey/webhook`, confirmación con `GET /transaction/:id`, base `node:sqlite` (`server/pey-db.mjs`, `server/pey-orders.mjs`), precios de demo de $20 y pruebas de fallos 5xx y reintentos.
- **Impresión en la P2S (PR #5 y #17):** cola `print_jobs` (`server/print-jobs.mjs`), rutas del agente de impresión, agente Node (`print-agent/`) con adaptador LAN de Bambu y simulador. Hay dos simuladores distintos: el del servidor (`PRINT_SIMULATOR=on`, `server/print-sim.mjs`; opt-in, PR #18) y el del agente de impresión (`PRINTER=sim`, valor por defecto en `print-agent/src/index.mjs`).
- **Logs de verificación** de pago confirmado, aviso enviado y estados del trabajo de impresión.
- **Pedido y pago por la web** (`/pedido`, respaldo si WhatsApp no está disponible; PR #16).
- **Avisos de pago e impresión** al chat de WhatsApp del cliente (issue #22, PR #25; `server/ghosty-board.mjs`). El envío por WhatsApp Business solo aplica con `GHOSTY_NOTIFY_MODE=board-reply`; por defecto se usa un turno de partner de la API de Ghosty.
- **Herramientas MCP de pedidos** para que el agente de WhatsApp pida, cotice y cobre (`server/pedidos-mcp.mjs`, PR #20, hechas a mano, sin SDK de MCP).
- **QR de Pey con expiración de 24 h** (#27).
- **Evitar segundo pago:** ocultar el QR de un pedido pagado y no reenviarlo (#28, PR #29).
- **Extensiones en la demo pública (`f87d084`, #13):** **declarado por el equipo** que cuenta dentro del Periodo; su propósito es agregar el MCP que usará Ghosty. Modifica archivos de la app previa (`app/.server/demo-middleware.ts`, `app/routes/api.extensions.ts`, `app/routes/extensions.tsx`).

### Estado de las pruebas de impresión

La integración con la impresora Bambu Lab P2S se probó con simulador y con clientes MQTT/FTP falsos (`docs/impresion-p2s.md`). **Declarado por el equipo:** la P2S real ya imprimió en otro contexto, pero el flujo completo de este proyecto (app + WhatsApp + impresora) **no está probado de punta a punta con la impresora real**. La prueba integral está prevista para el 13 de diciembre de 2026; este documento no afirma su resultado.

## Herramientas de IA

**Claude / Claude Code** se usó para escribir código, pruebas y documentación, y para redactar issues y PRs. Modelos que declaran los commits con `Co-Authored-By`:

- **Antes del corte:** Claude Fable 5.1, Claude Opus 5 y Claude Opus 5.5.
- **Desde el corte:** Claude Opus 5.5 y Claude Sonnet 5.5; algunos commits dicen solo «Claude».

Esos trailers solo prueban lo que cada commit declara; no afirmamos más modelos que esos.

- **Agentes de Ghosty** (plataforma de Ghosty Studio) crearon commits, issues y PRs con la cuenta `ghosty-studio[bot]`; algunos commits tienen autor `claude`.
- **En producción**, el agente de WhatsApp opera con IA para atender pedidos. Un humano define las reglas y revisa los cambios.

## Servicios y herramientas de terceros

- **Pey (CoDi):** cobro por QR y confirmación de pagos por webhook. Pey y CoDi son de terceros; este proyecto no tiene afiliación con ellos. Requiere cuenta y llaves propias del equipo. Pey devuelve el QR como imagen en base64 (`generateImage: true`) y, si no la trae, se dibuja desde `qrString` con `qrcode`.
- **Bambu Lab P2S:** impresora 3D que usa el agente de impresión por red local (LAN) con MQTT/FTP, según el protocolo LAN publicado por la comunidad. **No es una integración oficial de Bambu Lab ni la pieza impresa es un producto oficial de la marca.** Bambu Lab es una marca de terceros.
- **Herramientas externas del flujo de impresión** (se instalan aparte; el repositorio no las distribuye):
  - `ffmpeg` (LGPL-2.1-or-later; algunas partes opcionales son GPL, según cómo se compile): foto y timelapse, lo invoca `print-agent/src/bambu-lan.mjs`.
  - OpenSCAD (GPL-2.0-or-later, con excepción para CGAL): modelo `print-agent/models/llavero.scad`.
  - Bambu Studio CLI (AGPL-3.0): laminado, descrito como siguiente paso en `docs/impresion-p2s.md`.
- **WhatsApp Business (WABA) vía la API de Ghosty** (`/api/v2/partner/turns`, OAuth2, `/board/.../reply`): canal de mensajes con los clientes. No somos una integración oficial de WhatsApp Business.
- **`ghosty-dev`** (`gate.mjs`, `evidence.mjs`, skill y agente revisor en `.github/` y `.agents/`): herramientas de flujo de desarrollo de Ghosty, generadas por `ghosty-dev init` en el commit de corte.
- **EasyBits (Ghosty Lite / microVM):** hospedaje del agente y del sandbox. Ver `README.md`.
- **instabox** (`api.instabox.sh`): proveedor alternativo de cajas para el agente (`app/.server/agent-box.ts`); requiere llave propia.
- **Google Maps Platform** (Maps JavaScript API y Routes API): mapas y rutas de la app previa (`app/components/MapCard.tsx`, `app/hooks/useGoogleMapsScript.ts`); requiere llave propia y se usa bajo los términos de Google.
- **Google Tag Manager:** analítica que la app previa carga en producción (`app/root.tsx`).
- **Tipografía Cash Sans** (propietaria, de Block): `app/app.css` la carga desde `cash-f.squarecdn.com` y es de la app previa. **El equipo no ha confirmado tener licencia o permiso para usarla**; queda pendiente.

## Dependencias de código abierto

Licencias según el `package.json` de cada paquete instalado (para `mqtt` y `basic-ftp`, según el registro npm). No se revisaron las dependencias transitivas.

Dependencias que usa el flujo «Paga y se imprime» (servidor de pedidos y agente de impresión):

| Paquete | Uso | Origen | Licencia |
|---|---|---|---|
| `express` | Servidor HTTP y rutas de pedidos, `/pedido` y webhook de Pey | previa, reutilizada | MIT |
| `qrcode` | Respaldo: dibuja el QR desde `qrString` cuando Pey no devuelve la imagen (`server/pey-orders.mjs`) | previa, reutilizada | MIT |
| `compression`, `morgan`, `@react-router/express` | Las carga `server.js` para todas las rutas, incluidas las del flujo | previa, reutilizada | MIT |
| `mqtt` (`print-agent`) | Comunicación con la P2S | nueva en el Periodo | MIT |
| `basic-ftp` (`print-agent`) | Envío de archivos a la P2S | nueva en el Periodo | MIT |
| `node:sqlite` (Node, sin paquete adicional) | Base de datos de pedidos | nueva en el Periodo | Incluida en Node.js |

Dependencias de la app previa que siguen en `package.json` y no importa el flujo «Paga y se imprime», aunque viajan en el mismo build. Se declaran, pero no se presentan como trabajo del Periodo. El canal de Slack solo arranca con `SLACK_BOT_TOKEN`.

| Paquetes | Licencia |
|---|---|
| `@whiskeysockets/baileys`, `@slack/bolt`, `@easybits.cloud/sdk`, `@react-router/node`, `react`, `react-dom`, `react-router`, `motion`, `zod`, `ws`, `clsx`, `tailwind-merge` | MIT |
| `@radix-ui/react-collapsible`, `@radix-ui/react-dialog`, `@radix-ui/react-dropdown-menu`, `@radix-ui/react-scroll-area`, `@radix-ui/react-select`, `@radix-ui/react-slot`, `@radix-ui/react-switch`, `@radix-ui/react-tabs`, `@radix-ui/react-tooltip` | MIT |
| `@agentclientprotocol/sdk`, `streamdown`, `class-variance-authority` | Apache-2.0 |
| `lucide-react` | ISC |
| `@hapi/boom` | BSD-3-Clause |
| `isbot` | Unlicense |

Dependencias de desarrollo:

| Paquetes | Licencia |
|---|---|
| `vite`, `tailwindcss`, `@tailwindcss/vite`, `@tailwindcss/typography`, `tw-animate-css`, `@react-router/dev`, `@types/compression`, `@types/express`, `@types/morgan`, `@types/node`, `@types/qrcode`, `@types/react`, `@types/react-dom`, `@types/ws` | MIT |
| `typescript` | Apache-2.0 |

`package.json` declara rangos de versión (`^`). Hay lockfiles en la raíz y en `legacy/web/` y `legacy/web/client/` (material previo); `print-agent/` no tiene.

Interfaz derivada de goose Desktop (`NOTICE`): Apache-2.0.

## Derechos de uso y licencias

- **Licencia del repo:** el repositorio no incluye archivo `LICENSE`; no se publica bajo una licencia abierta. Las dependencias y el código de terceros conservan sus propias licencias.
- La base de la app (`blissito/acp-agent-ui`) no incluye `LICENSE`; el autor dio al equipo permiso verbal para usarla y presentarla. **Declarado por el equipo.**
- El material del taller (`docs/spec1` a `spec6`, `ESTADO.md`, y `legacy/` en el historial) es previo y de sus autores; no se presenta como trabajo del equipo en el Periodo y el equipo no declara un permiso escrito sobre él.
- La interfaz derivada de goose se usa bajo Apache-2.0 (ver `NOTICE`).
- La tipografía Cash Sans no tiene permiso confirmado (ver «Servicios y herramientas de terceros»).
- Pey, WhatsApp Business y EasyBits se usan con cuentas y acuerdos propios del equipo.
