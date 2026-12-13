# Originalidad y uso de terceros

## Resumen y fecha de corte

El hackatón evalúa el trabajo del Periodo de Construcción. Este documento separa lo que ya existía antes del hackatón de lo que se hizo durante él, y declara las herramientas, servicios y dependencias usados, según la sección 9 de las reglas (hackatonmexico.com/reglas).

**Fecha de corte:** commit `d5b8677d2aad03988d07c14507f808b7cdb2df12` (2026-12-10 20:08 UTC, «chore: preparar el repo para ghosty-dev»). Todo lo posterior a ese commit se considera trabajo del hackatón. Equipo: Prototipa Lab. Proyecto: «Paga y se imprime».

## Trabajo previo (antes del corte)

Existía antes del corte:

- La aplicación web del agente: chat, conexión ACP por WebSocket, tarjetas de herramientas y pensamiento, selector de modelo, historial de conversaciones y vista principal.
- Skills, artifacts, permisos y extensiones de la vista principal.
- Interfaz derivada de goose Desktop (Apache-2.0). Ver `NOTICE`: `app/theme/theme-tokens.ts`, `app/app.css` y `app/components/ui/`.
- Material de los talleres de Sistemas Agénticos (`docs/spec1` a `spec6`, `ESTADO.md`, `legacy/`). Su origen y licencia: **por confirmar**.

Lo que no aparece en la lista de abajo se asume previo, pero **no verifiqué archivo por archivo** qué existía antes del corte.

## Trabajo del Periodo de Construcción

Commits posteriores al corte (según el historial de `main`):

- **Cobro CoDi con Pey (issue #2, PR #5):** `POST /api/pedidos` con token, `numRef` de 7 dígitos, QR de Pey, webhook firmado en `/webhooks/pey` y `/api/pey/webhook`, confirmación con `GET /transaction/:id`, base de datos `node:sqlite` (`server/pey-db.mjs`, `server/pey-orders.mjs`).
- **Impresión en Bambu Lab P2S:** cola `print_jobs`, rutas del agente de impresión, agente Node (`print-agent/`) con adaptador LAN y simulador (`PRINT_SIMULATOR=on`).
- **Pedido y pago por la web** (`/pedido`, respaldo si WhatsApp no está disponible).
- **Herramientas MCP de pedidos** para que el agente de WhatsApp pida, cotice y cobre (`server/pedidos-mcp.mjs`).
- **Avisos de pago e impresión** al chat de WhatsApp del cliente (WABA, vía Ghosty).
- **QR de Pey con expiración de 24 h.**
- **Logs de verificación** y pruebas de los flujos anteriores.
- **Por confirmar:** el commit `f87d084` («el dueño administra las extensiones en la demo pública») toca funciones de la app previa. Confirmar si es trabajo nuevo o una adaptación de algo existente.
- Preparación del repo para la puerta de evidencia (`ghosty-dev`, `.github/`, `AGENTS.md`), que es el propio commit de corte.

## Herramientas de IA

- **Claude / Claude Code** se usó para escribir código, pruebas y documentación, y para redactar issues y PRs. Algunos commits llevan `Co-authored-by` de Claude. **Modelos concretos usados: por confirmar.**
- **Agentes de Ghosty** (plataforma de Ghosty Studio) crearon commits, issues y PRs con la cuenta `ghosty-studio[bot]`.
- **En producción**, el agente de WhatsApp opera con IA para atender pedidos. Un humano define las reglas, revisa los cambios y decide qué se mergea.

## Servicios de terceros

- **Pey (CoDi):** cobro por QR y confirmación de pagos por webhook. Pey es el procesador de pagos. Requiere cuenta y llaves propias. Pey devuelve el QR como imagen en base64 (`generateImage: true`) y, si no la trae, se dibuja desde `qrString` con `qrcode`.
- **Bambu Lab P2S:** impresora 3D que usa el agente de impresión por red local (LAN) y MQTT/FTP. **No es una integración oficial de Bambu Lab ni la pieza impresa es un producto oficial de la marca.** Bambu Lab es una marca de terceros.
- **WhatsApp Business (WABA) vía Ghosty:** canal de mensajes con los clientes. No somos una integración oficial de WhatsApp Business.
- **EasyBits (Ghosty Lite / microVM):** hospedaje del agente y del sandbox. Ver `README.md`.
- **Despliegue en Oracle** (`deploy/oracle/`, `docs/oracle-deployment.md`): **por confirmar** si es previo o del hackatón.

## Dependencias de código abierto

Dependencias que usa el flujo «Paga y se imprime» (servidor de pedidos y agente de impresión):

| Paquete | Uso | Licencia |
|---|---|---|
| `express` | Servidor HTTP y rutas de pedidos, `/pedido` y webhook de Pey | verificar |
| `qrcode` | Dibuja el QR desde `qrString` cuando Pey no devuelve la imagen (`server/pey-orders.mjs`) | verificar |
| `mqtt` (`print-agent`) | Comunicación con la P2S | verificar |
| `basic-ftp` (`print-agent`) | Envío de archivos a la P2S | verificar |
| `node:sqlite` (Node, sin paquete adicional) | Base de datos de pedidos | Incluida en Node.js |

Interfaz derivada de goose (`NOTICE`): Apache-2.0, según `NOTICE`.

Dependencias de la app previa que siguen en `package.json` pero no usa el flujo Paga y se imprime: `@whiskeysockets/baileys`, `@slack/bolt`, `@easybits.cloud/sdk`, `@agentclientprotocol/sdk`, `react`, `react-dom`, `react-router`, `@react-router/*`, `compression`, `morgan`, `streamdown`, `motion`, `lucide-react`, `zod`, `ws`, `tailwindcss`, `vite` y `typescript`. Su licencia no se ha verificado; no son parte del trabajo evaluado.

Las versiones exactas están en `package.json` y `print-agent/package.json` (este último solo declara `mqtt` y `basic-ftp`).

## Derechos de uso y licencias

- **El repositorio no tiene archivo `LICENSE`.** Queda **pendiente del equipo** definir la licencia del proyecto. Este documento no asigna ninguna.
- El uso de goose y del material de los talleres debe confirmarse con sus licencias originales (ver `NOTICE`).
- Pey, WhatsApp Business y EasyBits requieren cuentas y acuerdos de uso propios del equipo. Confirmar que estén vigentes y que el uso sea permitido para el hackatón.

## Pendientes por confirmar

1. Licencia del proyecto (no existe `LICENSE`).
2. Origen y licencia del material de Sistemas Agénticos (`docs/spec*`, `legacy/`).
3. Licencias reales de las dependencias marcadas «verificar».
4. Modelos concretos de IA usados para desarrollar.
5. Si `deploy/oracle/` y `docs/oracle-deployment.md` son previos o del hackatón.
6. Si el commit `f87d084` (extensiones en la demo pública) es trabajo nuevo o adaptación de algo previo.
7. Confirmar que las cuentas de Pey, WABA y EasyBits sean del equipo y estén vigentes para el hackatón.
