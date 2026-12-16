# Originalidad y uso de terceros

## Resumen y fecha de corte

El hackatón evalúa el trabajo del Periodo de Construcción (14 de noviembre al 15 de diciembre de 2026, cierre de entregas a las 23:59 hora de CDMX). Este documento separa lo que ya existía antes de lo que se hizo durante el hackatón, y declara las herramientas, servicios y dependencias usados, según la sección 9 de las reglas (hackatonmexico.com/reglas).

**Equipo:** Prototipa Lab. **Proyecto:** «Paga y se imprime» (pides por WhatsApp, pagas con CoDi y una impresora 3D fabrica tu pieza).

**Fecha de corte (inclusive):** commit `d5b8677d2aad03988d07c14507f808b7cdb2df12` (2026-12-10 20:08 UTC, «chore: preparar el repo para ghosty-dev (puerta de evidencia)»). El 10 de diciembre se decidió el proyecto «Paga y se imprime» y llegó la impresora. Todo commit de `main` desde ese commit, inclusive, es trabajo del Periodo; todo lo anterior se declara como previo, aunque haya caído dentro de las fechas oficiales del Periodo. Es una declaración conservadora: ante la duda, se declara como previo. El corte y todos los commits citados son verificables en el historial público de este repositorio.

## Resumen: qué existía y qué se hizo en el Periodo

| Componente | Estado | Dónde |
|---|---|---|
| App web del agente (chat, ACP/WebSocket, hub, artifacts, permisos, extensiones), corriendo en una VM de Oracle | **Previo** | `app/`, `server.js`, `deploy/oracle/` |
| Agente en una caja de EasyBits (Ghosty Lite) o instabox, conectado por ACP | **Previo** | `app/.server/agent-box.ts`, `docs/ghosty-lite-instabox.md` |
| Cobro CoDi con la API de Pey: QR, webhook, verificación del pago, pedidos | **Nuevo** | `server/pey-*.mjs`, `server/pedidos-mcp.mjs` |
| Impresión 3D: cola de trabajos, agente local de impresión para la Bambu Lab P2S, foto, timelapse y cámara en vivo | **Nuevo** | `server/print-*.mjs`, `print-agent/` |
| Herramientas MCP y avisos del agente de WhatsApp (Ghosty) | **Nuevo** | `server/pedidos-mcp.mjs`, `server/ghosty-hook.mjs`, `docs/avisos-whatsapp.md` |
| Instrucciones (prompt) del agente de WhatsApp | **Nuevo**, fuera de este repositorio | Ghosty Studio |
| Pedido y pago por la web (`/pedido`) y página pública `/en-vivo` | **Nuevo** | `server/pedido.html`, `server/print-live.mjs` |
| Landing de Prototipa Lab (`https://prototipa-lab.ismaelfrancisco.tech/`) | **Nuevo**, fuera de este repositorio | Ghosty Studio, sin repositorio |

## Trabajo previo (antes del corte)

Existía antes del corte (último commit previo: `d5f399a`, 2026-11-26):

- La aplicación web del agente: chat, conexión ACP por WebSocket, tarjetas de herramientas y pensamiento, selector de modelo, historial de conversaciones y vista principal (`app/`, `server.js`, `scripts/`).
- **Infraestructura ya en marcha.** La app ya corría en una VM de Oracle detrás de Caddy con TLS (`deploy/oracle/`, `docs/oracle-deployment.md`), desde aproximadamente septiembre de 2026 (el equipo no registró la fecha exacta). El agente ya corría en una caja de EasyBits (Ghosty Lite) o instabox. Esa infraestructura no se construyó en el Periodo; el trabajo nuevo se desplegó sobre ella.
- Skills (`.agents/skills`), artifacts, permisos y extensiones de la vista principal.
- Interfaz derivada de goose Desktop (Apache-2.0). Ver `NOTICE`: `app/theme/theme-tokens.ts`, `app/app.css` y `app/components/ui/`.
- Material del taller **Sistemas Agénticos** (fixtergeek): `docs/spec1` a `spec6`, `ESTADO.md` y `legacy/` (ya eliminada; queda en el historial de git).
- Integraciones de la app previa que no usa el flujo del proyecto: WhatsApp por Baileys, canal de Slack, Google Maps.

**Origen de la base.** La app previa parte del repositorio `blissito/acp-agent-ui` (taller Sistemas Agénticos, de blissito/Fixter), que el README indica como punto de partida. **Declarado por el equipo:** tiene permiso verbal del autor de esa base para usarla y presentarla. Ese repositorio no incluye archivo `LICENSE` en su raíz, por lo que el permiso es el del autor y no el de una licencia publicada.

## Trabajo del Periodo de Construcción

Todo lo que entra a `main` desde el corte (historial de `main`, commits del 10 al 15 de diciembre de 2026):

- **Preparación del repo para la puerta de evidencia** (`ghosty-dev`, `.github/`, `AGENTS.md`): el propio commit de corte y el PR #4 (issue #3).
- **Cobro CoDi con Pey (issue #2, PR #5):** esta integración con CoDi es nueva para el hackatón. `POST /api/pedidos` con token, `numRef` de 7 dígitos, QR de Pey, webhook firmado e idempotente en `/webhooks/pey` y `/api/pey/webhook`, confirmación con `GET /transaction/:id` (la API es la fuente de verdad; el webhook solo avisa), base `node:sqlite` (`server/pey-db.mjs`, `server/pey-orders.mjs`) y pruebas de fallos 5xx y reintentos. No se imprime sin pago confirmado.
- **Impresión en la P2S (PR #5 y #17):** cola `print_jobs` (`server/print-jobs.mjs`), rutas del agente de impresión y el **agente local de impresión** (`print-agent/`), que corre junto a la impresora y la maneja por red local con un adaptador LAN de Bambu. Hay dos simuladores distintos: el del servidor (`PRINT_SIMULATOR=on`, `server/print-sim.mjs`; opt-in, PR #18) y el del agente de impresión (`PRINTER=sim`, valor por defecto en `print-agent/src/index.mjs`).
- **Logs de verificación** de pago confirmado, aviso enviado y estados del trabajo de impresión.
- **Pedido y pago por la web** (`/pedido`, respaldo si WhatsApp no está disponible; PR #16).
- **Avisos de pago, impresión y entrega** al chat de WhatsApp del cliente (issue #22; `server/ghosty-hook.mjs`, `docs/avisos-whatsapp.md`). Salen por el «aviso de entrada» de Ghosty (`GHOSTY_INBOUND_HOOK_URL`). El aviso «imprimiendo» incluye la liga de la cámara en vivo.
- **Agente de WhatsApp (Ghosty):** atiende al cliente por WhatsApp con las herramientas MCP de pedidos (`server/pedidos-mcp.mjs`, PR #20, hechas a mano, sin SDK de MCP): ver el catálogo, crear el pedido con su QR, consultar el estado y entregar foto y timelapse. El código de las herramientas y los avisos está en este repositorio y es trabajo del Periodo. Las instrucciones (prompt) del agente se administran en Ghosty Studio y no están en este repositorio.
- **QR de Pey con expiración de 24 h** (#27).
- **Evitar segundo pago:** ocultar el QR de un pedido pagado y no reenviarlo (#28, PR #29).
- **Foto y timelapse de la impresión:** el agente de impresión graba un timelapse propio de la cámara de la impresora y toma la foto de la pieza terminada. `estado_pedido` devuelve las ligas de foto y timelapse solo para el `ghostyRef` del pedido (PR #40 y commits del 15 de diciembre).
- **Confirmación de cama libre** antes de cada impresión, desde el teléfono o la terminal (`server/print-bed.mjs`, `print-agent/src/bed.mjs`).
- **Página pública `/en-vivo`**, sin controles, con la cámara de la impresora mientras se imprime (issue #41, PR #42; `server/print-live.mjs`, `print-agent/src/live.mjs`).
- **Modo demo de impresión:** las bases se preimprimen en negro con una cavidad y, al confirmarse el pago, se imprime por separado solo la placa con las iniciales (1 a 3 letras A-Z), con letras de 0.6 mm para acortar el tiempo. Modelos en OpenSCAD (`print-agent/models/`).
- **Pieza «nave espacial»** (PR #43): pieza completa de colección con el texto «P Lab» grabado, sin iniciales, laminada desde un archivo 3MF y siempre en modo normal (ignora el modo demo). Solo está disponible con `PEY_NAVE=on`. **Desde el 15 de diciembre está desactivada y no aparece en el catálogo público** (`listar_catalogo` solo devuelve llavero, placa y portatarjetas), por la licencia del modelo base. El código sigue en el repositorio. Es una nave genérica, sin logos ni marcas; **no es un producto oficial de ninguna marca ni empresa aeroespacial**. El modelo 3D base **no es del equipo**: lo creó un tercero («M of WIDesigner») y está publicado en MakerWorld (https://makerworld.com/en/models/77793-spacex-starship-keychain) bajo una licencia que restringe el uso comercial. Ver «Servicios y herramientas de terceros» y «Derechos de uso y licencias».
- **Extensiones en la demo pública (`f87d084`, #13):** **declarado por el equipo** que cuenta dentro del Periodo; su propósito es agregar el MCP que usará Ghosty. Modifica archivos de la app previa (`app/.server/demo-middleware.ts`, `app/routes/api.extensions.ts`, `app/routes/extensions.tsx`).
- **Landing de Prototipa Lab** (`https://prototipa-lab.ismaelfrancisco.tech/`): sitio de presentación del estudio y del servicio, hecho dentro del Periodo y alojado en Ghosty Studio. No tiene repositorio; se declara por transparencia. **Declarado por el equipo.**

### Estado de las pruebas de impresión

La integración con la impresora Bambu Lab P2S se probó primero con simulador y con clientes MQTT/FTP falsos (`docs/impresion-p2s.md`). **Declarado por el equipo:** el 14 y 15 de diciembre se hicieron pruebas reales de punta a punta (WhatsApp, cobro CoDi con Pey, impresión en la P2S, foto, timelapse y recibo), con la pieza llavero, cobro real de $0.01 MXN e iniciales de hasta 3 letras. El equipo conserva videos y fotos de todo el flujo, y los muestra en el video de la entrega. Una pieza pequeña de prueba tomó 24 minutos, por eso no se promete un tiempo fijo de fabricación: depende del tamaño, la geometría y la calidad.

### Precios

Los montos usados en la demo y en las pruebas son solo de demostración: **$0.01 MXN** para el llavero (pruebas reales). La nave tuvo un precio de demostración de $20 MXN mientras estuvo activa; ya no se ofrece. El precio comercial real se estimará según complejidad, tamaño, tiempo de máquina, material, personalización y acabado.

## Cómo probar

1. Pedir el llavero por WhatsApp al agente de Prototipa Lab, o entrar a `/pedido` en la web, indicando de 1 a 3 iniciales (letras A-Z, sin acentos).
2. Pagar el QR de CoDi desde cualquier app bancaria (monto de demostración, p. ej. $0.01 MXN). El QR vence en 24 horas.
3. Solo cuando Pey confirma el pago y se verifica la transacción, el trabajo pasa a la cola. Mientras se imprime, la cámara se ve en `/en-vivo`.
4. Al terminar, el cliente recibe por WhatsApp la foto, el timelapse y el recibo.

Sin pago confirmado no hay impresión. La nave espacial está desactivada (`PEY_NAVE` apagado) y no forma parte de la prueba.

## Herramientas de IA

**Claude / Claude Code** se usó para escribir código, pruebas y documentación, y para redactar issues y PRs. Modelos que declaran los commits con `Co-Authored-By`:

- **Antes del corte:** Claude Fable 5.1, Claude Opus 5 y Claude Opus 5.5.
- **Desde el corte:** Claude Opus 5.5 y Claude Sonnet 5.5; algunos commits dicen solo «Claude».

Esos trailers solo prueban lo que cada commit declara; no afirmamos más modelos que esos.

- **Agentes de Ghosty** (plataforma de Ghosty Studio) crearon commits, issues y PRs con la cuenta `ghosty-studio[bot]`; algunos commits tienen autor `claude`.
- **En producción**, el agente de WhatsApp opera con IA para atender pedidos. Un humano define las reglas y revisa los cambios.

Las reglas del hackatón permiten usar IA sin restricción; la declaramos por transparencia.

## Servicios y herramientas de terceros

- **Pey (CoDi):** cobro por QR y confirmación de pagos por webhook (especificación OpenAPI de Pey, CoDi API v2026-10-20). Pey y CoDi son de terceros; este proyecto no tiene afiliación con ellos. Requiere cuenta y llaves propias del equipo; no hay sandbox, así que las pruebas son en producción. Pey devuelve el QR como imagen en base64 (`generateImage: true`) y, si no la trae, se dibuja desde `qrString` con `qrcode`.
- **Bambu Lab P2S:** impresora 3D que usa el agente de impresión por red local (LAN) con MQTT/FTP, según el protocolo LAN publicado por la comunidad. **No es una integración oficial de Bambu Lab ni la pieza impresa es un producto oficial de la marca.** Bambu Lab es una marca de terceros.
- **Modelo 3D de la nave (MakerWorld):** modelo creado por un tercero («M of WIDesigner»), publicado en https://makerworld.com/en/models/77793-spacex-starship-keychain. **Licencia indicada en la página (leída el 15 de diciembre de 2026): Standard Digital File License.** Su texto dice que no se puede compartir, sublicenciar, vender, rentar, alojar, transferir ni distribuir las versiones digitales o impresas del objeto ni obras derivadas, y que el objeto no puede usarse sin permiso de ninguna forma en que se cobre dinero. **El equipo no tiene permiso del autor.** **Declarado por el equipo:** la nave se imprimió solo como prueba de demostración con familiares, para mostrar el flujo en el video; no se vendió ni se ofrece comercialmente, y el modelo no se redistribuye (no está en este repositorio). **La nave se retiró del catálogo público el 15 de diciembre de 2026.** Si se quisiera ofrecer a clientes, haría falta permiso del autor o un modelo propio. La pieza es una nave genérica, sin logos ni marcas, y no es un producto oficial de ninguna marca.
- **Herramientas externas del flujo de impresión** (se instalan aparte; el repositorio no las distribuye):
  - `ffmpeg` (LGPL-2.1-or-later; algunas partes opcionales son GPL, según cómo se compile): foto, timelapse y cámara en vivo, lo invoca `print-agent/src/bambu-lan.mjs`.
  - OpenSCAD (GPL-2.0-or-later, con excepción para CGAL): modelo `print-agent/models/llavero.scad`.
  - Bambu Studio CLI (AGPL-3.0): laminado, descrito en `docs/impresion-p2s.md`.
- **WhatsApp Business (WABA) vía la API de Ghosty** (avisos de entrada: `/api/hooks/in/…`): canal de mensajes con los clientes. No somos una integración oficial de WhatsApp Business.
- **Ghosty Studio** (agente de WhatsApp, tablero de pedidos y alojamiento de la landing): plataforma de terceros con cuenta propia del equipo. La configuración del agente vive allí.
- **`ghosty-dev`** (`gate.mjs`, `evidence.mjs`, skill y agente revisor en `.github/` y `.agents/`): herramientas de flujo de desarrollo de Ghosty, generadas por `ghosty-dev init` en el commit de corte.
- **EasyBits (Ghosty Lite / microVM):** hospedaje del agente y del sandbox. Ver `README.md`.
- **instabox** (`api.instabox.sh`): proveedor alternativo de cajas para el agente (`app/.server/agent-box.ts`); requiere llave propia.
- **Oracle Cloud (VM) y Caddy:** hospedaje de la app y TLS (`deploy/oracle/`). Previo.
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
- **El modelo 3D de la nave es de un tercero y su licencia (Standard Digital File License) no permite cobrar por el objeto impreso sin permiso del autor.** El equipo no tiene ese permiso, declara que la nave fue solo una prueba de demostración con familiares, sin venta comercial, y la retiró del catálogo público (ver «Servicios y herramientas de terceros»).
- Pey, WhatsApp Business, EasyBits y Ghosty Studio se usan con cuentas y acuerdos propios del equipo.

## Verificación

Para verificar autoría y fechas: el historial público de `main` y los PRs de este repositorio (los commits de corte y posteriores están citados arriba), y el video de la entrega, que muestra el flujo completo.
