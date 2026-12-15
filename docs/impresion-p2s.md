# Impresión en la Bambu Lab P2S

Un pedido pagado (webhook de Pey ya confirmado con `GET /transaction/{id}`) crea **un** trabajo en la cola `print_jobs`. La P2S no se conecta al servidor: un **agente** (`print-agent/`) corre en una computadora de la misma red local que la impresora, **pregunta** al servidor por HTTPS cuál es el siguiente trabajo y lo imprime. No hay puertos abiertos ni VPN.

```
Pey ─webhook→ servidor (print_jobs) ←HTTPS─ agente (red local) ─LAN→ P2S
                    │                          └ sube foto + timelapse
                    └─ aviso al cliente en Ghosty: «Tu llavero AB está lista»
```

## Reglas

- Sólo `PeyDb.markPaid` crea trabajos, y sólo la primera vez que un pedido pasa a `paid`. Un pedido `pending` nunca imprime.
- El folio es el `numRef` (clave única). Un `numRef` ya usado por un pedido no se asigna a otro.
- Estados: `en_cola` → `imprimiendo` → `terminado` | `error` (el motivo queda en `motivo`).
- Un trabajo tomado que el agente deja de reportar (`PRINT_STALE_SECONDS`, 300 por default) vuelve a `en_cola` si aún no imprimía; si ya imprimía pasa a `error`. **Nada se reimprime ni se reintenta solo.**
- Si falla la impresora, el cliente recibe un aviso con el folio. Si falla el aviso, el trabajo no cambia.
- El aviso llega al WhatsApp del cliente por el aviso de entrada de Ghosty (`GHOSTY_INBOUND_HOOK_URL`): ver [avisos-whatsapp.md](avisos-whatsapp.md).

## Servidor (variables de entorno)

| Variable | Para qué |
|---|---|
| `PRINT_AGENT_TOKENS` | Un Bearer por agente: `mac-frank:<token>,minipc:<token>`. Quitar un renglón revoca ese agente. Sin ella, las rutas del agente responden 503. Genera cada token con `openssl rand -hex 32`. |
| `PRINT_MEDIA_DIR` | Dónde se guardan la foto y el timelapse (default `.data/print-media`). |
| `PRINT_STALE_SECONDS` | Plazo sin reportes antes de devolver/marcar error (300). |
| `PUBLIC_URL` | Origen público del servidor; con él el aviso lleva los enlaces de foto y timelapse. |
| `PEDIDOS_TOKEN` | El mismo de los pedidos: sirve para consultar un trabajo. |

Consultar por orden: `GET /api/print/jobs/<orderId o numRef>` con `Authorization: Bearer $PEDIDOS_TOKEN` → `{ numRef, estado, motivo, pieza, iniciales, foto, timelapse, … }`.

Rutas del agente (Bearer del agente): `POST /api/agent/jobs/next` (200 con el trabajo o 204), `POST /api/agent/jobs/:numRef/estado` (`{estado: imprimiendo|terminado|error, motivo}`; `imprimiendo` repetido sirve de latido), `PUT /api/agent/jobs/:numRef/media/foto|timelapse` (`image/jpeg|png`, `video/mp4`).

## Simulador interno (sólo pruebas, PRINT_SIMULATOR=on)

Con `PRINT_SIMULATOR=on` el servidor corre un simulador dentro del propio proceso (`server/print-sim.mjs`): genera un token aleatorio que sólo vive en memoria, usa las mismas rutas del agente contra `127.0.0.1`, toma cada trabajo, lo deja 5 s en `imprimiendo` y lo marca `terminado`. El aviso al cliente dice «Tu llavero AB está lista (impresión simulada, folio …)», sin foto ni timelapse. **Está apagado por default:** sin `PRINT_SIMULATOR=on`, un pedido pagado sin agente se queda `en_cola` y lo imprime el agente real cuando se conecte. Con el simulador encendido y un agente real a la vez, compiten por la cola: no lo dejes encendido en producción con clientes reales.

## Preparar la P2S (una vez)

1. En la pantalla: **Ajustes → Red → Solo LAN** activado, y **Modo Desarrollador** activado (permite MQTT y FTPS locales).
2. Anota de ahí la **IP**, el **código de acceso** y el **número de serie** (en la etiqueta o en Ajustes → Dispositivo).
3. Deja una tarjeta SD puesta (el timelapse se guarda en ella) y el timelapse activado en el laminador.
4. El agente habla con la impresora por MQTT TLS `:8883` (usuario `bblp`) y FTPS `:990` (usuario `bblp`); la cámara por RTSP `:322`. Todo local.

## Correr el agente

Necesita Node 22+ y `ffmpeg` (para la foto). Desde la carpeta `print-agent/`:

```sh
npm install
# Primero con el simulador, sin impresora:
PRINT_SERVER_URL=https://tu-servidor PRINT_AGENT_TOKEN=<token> PRINTER=sim npm start
# Con la P2S:
PRINT_SERVER_URL=https://tu-servidor PRINT_AGENT_TOKEN=<token> PRINTER=bambu \
  BAMBU_IP=192.168.1.50 BAMBU_SERIAL=<serie> BAMBU_ACCESS_CODE=<código> \
  PRINT_MODELS_DIR=./models npm start
```

| Variable del agente | |
|---|---|
| `PRINT_SERVER_URL`, `PRINT_AGENT_TOKEN` | Servidor y el token de este agente (el de `PRINT_AGENT_TOKENS`). |
| `PRINTER` | `sim` (default) o `bambu`. |
| `BAMBU_IP`, `BAMBU_SERIAL`, `BAMBU_ACCESS_CODE` | De la P2S. **Nunca van al repo**: ponlas en el entorno del servicio o en un archivo fuera del repo con permisos 600. |
| `PRINT_MODELS_DIR` | Carpeta con `<pieza>.3mf` ya laminado (demo). |
| `PRINT_BUILD_CMD` | Opcional: programa que se ejecuta como `cmd <pieza> <iniciales> <salida.3mf>` y deja el `.3mf` con las iniciales puestas. |
| `PRINT_POLL_SECONDS` | Cada cuánto pregunta por trabajos (10). |

### Como servicio

- **macOS** (demo, la Mac del dueño): un `LaunchAgent` en `~/Library/LaunchAgents/` que ejecute `node /ruta/print-agent/src/index.mjs`, con las variables en `EnvironmentVariables` del plist (archivo fuera del repo, `chmod 600`).
- **Linux** (mini PC / Raspberry): una unidad `systemd` con `EnvironmentFile=/etc/print-agent.env` (`chmod 600`), `ExecStart=/usr/bin/node /opt/print-agent/src/index.mjs`, `Restart=always`.

## Modelos

`print-agent/models/llavero.scad` (48×20×4.2 mm) toma `iniciales` como parámetro: `openscad -D 'iniciales="AB"' -o llavero-AB.stl llavero.scad`. Placa y portatarjetas quedan para después: sin su `.3mf` el trabajo termina en `error` con «no hay modelo laminado».

Para la demo se usa un `.3mf` ya laminado por pieza (la meta es acercarse a 5 minutos con la base preimpresa). El laminado automático con las iniciales (OpenSCAD → Bambu Studio CLI) se conecta con `PRINT_BUILD_CMD`.

## Qué está probado y qué no

- Probado en pruebas automáticas (`npm run test:print`): creación única del trabajo, estados, error con aviso y sin reintento, latido/abandono, reclamo atómico, agente contra el servidor real con la impresora simulada, y el adaptador Bambu con MQTT/FTPS falsos.
- **Sin probar con hardware:** el adaptador `BambuLanPrinter` (protocolo LAN de la comunidad), la foto por RTSP, la descarga del timelapse de la SD y el laminado real. Eso lo prueba el dueño en su Mac con la P2S; empezar con `PRINTER=sim` y luego `bambu`.
