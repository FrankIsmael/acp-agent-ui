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
# Demo con la P2S: cada pedido con sus iniciales, arranque rápido, ranura 4 del AMS:
PRINT_SERVER_URL=https://tu-servidor PRINT_AGENT_TOKEN=<token> PRINTER=bambu \
  BAMBU_IP=192.168.1.50 BAMBU_SERIAL=<serie> BAMBU_ACCESS_CODE=<código> \
  PRINT_BUILD_CMD=./bin/build-model.mjs PRINT_DEMO=on PRINT_AMS_TRAY=3 npm start
```

Prueba directa de la impresora, sin servidor ni pedido (así se hizo la primera impresión): `node --env-file=$HOME/.print-agent.env bin/imprimir.mjs models/llavero-PEL-demo.3mf`. Toma las credenciales del archivo, respeta `PRINT_DEMO` y `PRINT_AMS_TRAY`, registra el avance y guarda `imprimir-capa.jpg`, `imprimir-final.jpg` e `imprimir-timelapse.mp4` en la carpeta actual. El archivo de credenciales vive fuera del repo.

| Variable del agente | |
|---|---|
| `PRINT_SERVER_URL`, `PRINT_AGENT_TOKEN` | Servidor y el token de este agente (el de `PRINT_AGENT_TOKENS`). |
| `PRINTER` | `sim` (default) o `bambu`. |
| `BAMBU_IP`, `BAMBU_SERIAL`, `BAMBU_ACCESS_CODE` | De la P2S. **Nunca van al repo**: ponlas en el entorno del servicio o en un archivo fuera del repo con permisos 600. |
| `PRINT_MODELS_DIR` | Carpeta con `<pieza>.3mf` ya laminado (demo). |
| `PRINT_BUILD_CMD` | Programa que se ejecuta como `cmd <pieza> <iniciales> <salida.3mf>` y deja el `.3mf` con las iniciales puestas. El del repo es `./bin/build-model.mjs` (OpenSCAD + Bambu Studio instalados). Sin esta variable se imprime `<pieza>.3mf` tal cual, **sin** las iniciales del pedido. |
| `PRINT_AMS_TRAY` | Ranura del AMS, entero desde 0 (la ranura 4 es `3`). Sin ella se imprime del carrete externo (`use_ams` falso, sin `ams_mapping`). Un valor que no sea un entero detiene el arranque. |
| `PRINT_DEMO` | `on` para demos: sin nivelación ni calibración de vibración, y velocidad «sport» desde la primera capa (`print_speed` `3`; la escala es 1 silencio, 2 estándar, 3 sport, 4 ludicrous). Con `build-model.mjs` además recorta el G-code de arranque (sin sonido, calibración de extrusión, limpieza larga de boquilla, barrido de vibración ni nivelación: usa la malla guardada; el calentado de boquilla y la purga que van después se quedan) y lamina con capas de 0.28 mm (la primera sigue en 0.2). Usarlo solo con la misma placa, limpia y ya nivelada. |
| `PRINT_POLL_SECONDS` | Cada cuánto pregunta por trabajos (10). |

### Cama libre antes de cada pedido

El agente no sabe si la cama está vacía. Con `PRINTER=bambu` no toma ningún trabajo hasta que alguien lo confirma: al arrancar y después de cada pedido, también si terminó en error. Mientras tanto los pedidos pagados siguen en la cola, en orden de llegada. Retira la pieza cuando haya enfriado y confirma de una de dos formas:

- **Desde el celular:** pon `PRINT_OWNER_KEY` en el servidor (`openssl rand -hex 24`) y abre una vez `https://tu-servidor/cama#<llave>`; el celular la recuerda. La página muestra una foto de la cama y el botón «cama libre». Quien tenga la llave puede autorizar la siguiente impresión: no la compartas ni la pongas en el chat del agente de WhatsApp.
- **En la terminal del agente:** escribe `libre`.

**Aviso por WhatsApp:** con `PRINT_OWNER_REF=wa:<tu teléfono>` en el servidor, cada vez que la impresora espera te llega una liga que sirve solo para esa confirmación (ver el estado `cama` en `docs/avisos-whatsapp.md`).

### Cámara en vivo

`/en-vivo` es pública y no enciende la cámara. Fuera de aire dice «Fuera de aire» y no conserva el último cuadro. Al aire, el video se actualiza solo y alrededor está el texto de los servicios (llavero, placa, portatarjetas, $20). No muestra folio, teléfono, iniciales, cola ni el botón de cama libre, y no tiene pausa, velocidad ni forma de lanzar una impresión.

La enciendes tú, de dos maneras:

- En la terminal del agente: `en vivo` empieza y `corte` termina. Sirve también mientras hay una pieza en la cama: un pedido no abre la cámara.
- En el celular: `https://tu-servidor/en-vivo/control#<PRINT_OWNER_KEY>` (la misma llave de `/cama`; el celular la recuerda). Esa llave no sale en `/en-vivo`.

El agente abre el RTSP en tu red y empuja el MJPEG. Si el agente se cae, a los pocos segundos la página vuelve a «Fuera de aire» sola.

### Como servicio

Sin terminal sólo se puede confirmar desde el celular.

- **macOS** (demo, la Mac del dueño): un `LaunchAgent` en `~/Library/LaunchAgents/` que ejecute `node /ruta/print-agent/src/index.mjs`, con las variables en `EnvironmentVariables` del plist (archivo fuera del repo, `chmod 600`).
- **Linux** (mini PC / Raspberry): una unidad `systemd` con `EnvironmentFile=/etc/print-agent.env` (`chmod 600`), `ExecStart=/usr/bin/node /opt/print-agent/src/index.mjs`, `Restart=always`.

## Modelos

`print-agent/models/llavero.scad` es la placa de la primera impresión (redonda, con ojal y hueso calado; 31.6×40 mm, base 1.5 mm + letras 1 mm; el cuerpo está en `llavero-cuerpo.scad`) y toma `iniciales` (1 a 3 letras) como parámetro: `openscad -D 'iniciales="AB"' -o llavero-AB.stl llavero.scad`. Placa y portatarjetas quedan para después: sin su `.3mf` el trabajo termina en `error` con «no hay modelo laminado».

Con `PRINT_BUILD_CMD=./bin/build-model.mjs` cada pedido se lamina con sus iniciales (OpenSCAD → Bambu Studio CLI, perfiles «0.24mm Standard @BBL P2S» y «Bambu PLA Basic», placa Textured PEI; se cambian con `PRINT_PROCESS` y `PRINT_FILAMENT`). Tarda unos 2 s. Prueba a mano: `PRINT_DEMO=on ./bin/build-model.mjs llavero PEL /tmp/llavero-PEL.3mf`. Bambu Studio estima 3 min 13 s con `PRINT_DEMO=on` y 9 min 50 s sin él. Esa estimación no está impresa: la primera placa (CAN, base de 2 mm, con preparación) tardó 10 min 41 s. `models/llavero-PEL.3mf` y `llavero-PEL-demo.3mf` son la placa con PEL ya laminada.

## Qué está probado y qué no

- Probado en la P2S (primera impresión, iniciales CAN, base de 2 mm): subida del `.3mf`, arranque por LAN, foto por RTSP y filamento de la ranura 4 del AMS. Terminó sin error en 10 min 41 s (preparación 6 min 56 s, impresión 3 min 45 s). La velocidad se puso a mano y la impresora reportó `spd_lvl` 2, que en esta escala es estándar, no sport.
- Probado en pruebas automáticas (`npm run test:print`): creación única del trabajo, estados, error con aviso y sin reintento, latido/abandono, reclamo atómico, agente contra el servidor real con la impresora simulada, y el adaptador Bambu con MQTT/FTPS falsos.
- **Sin probar en la impresora:** el arranque rápido (sin nivelar, con la malla guardada), las capas de 0.28 mm, el cambio automático a sport (`print_speed` `3`) y la descarga del timelapse de la SD. Empezar con `PRINTER=sim` y luego `bambu`.

## Pieza `nave` (demo en video, rama `demo/starship`)

La nave espacial no lleva iniciales (el texto «P Lab» ya está en el modelo). `print-agent/models/starship-spacial.3mf` viene sin laminar: `build-model.mjs` lo lamina con Bambu Studio CLI sin OpenSCAD (`build-model.mjs nave - salida.3mf`). Con `PRINT_DEMO=on`: 296 capas de 0.28 mm, unos 22 min, 82.8 mm de alto, 7.8 g de PLA. Sin `PRINT_BUILD_CMD` se imprime `models/nave.3mf` (laminada sin recortes de arranque; los `.3mf` están en `.gitignore`, se regenera con el comando anterior). Instrucciones de Ghosty: `print-agent/ghosty-instructions-v2.md`.

### Activar la nave (sólo para grabar)

- **App/servidor Pey:** `PEY_NAVE=on`. Sin esa variable la nave no sale en `listar_catalogo` ni se puede pedir (`main` se comporta como siempre). Precio por defecto $20; no hace falta ponerla en `PEY_PRECIOS`.
- **print-agent:** necesita `models/starship-spacial.3mf` (local, gitignored). La nave **ignora `PRINT_DEMO`**: se lamina con `PRINT_PROCESS` (o 0.24 mm) y la impresora nivela y usa la velocidad del G-code, aunque el resto de piezas vayan en demo.
- Instrucciones para Ghosty: `print-agent/ghosty-instructions-v2.md` (las originales no se tocan).
