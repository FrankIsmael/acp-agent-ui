# Avisos al cliente en su WhatsApp Business (board-reply)

Cuando Pey confirma un pago y cuando termina (o falla) una impresión, el servidor le avisa al cliente en Ghosty. Hay dos formas, elegidas con `GHOSTY_NOTIFY_MODE`:

| `GHOSTY_NOTIFY_MODE` | Qué hace |
|---|---|
| *(vacío, default)* | Turno de partner a `POST /api/v2/partner/turns` (`groupId` = `ghostyRef`), igual que antes. |
| `board-reply` | Le pide al agente que conteste en la **misma conversación de WhatsApp Business** del cliente: `POST /api/v2/agents/{GHOSTY_AGENT_ID}/board/conversations/{ghostyRef}/reply` con `{ "directive": "…" }` y `Authorization: Bearer <access token>`. |

`ghostyRef` es el del pedido (el teléfono o el id de la tarjeta del tablero) y va codificado en la URL. El aviso corre en segundo plano: el webhook de Pey (y el reporte del agente de impresión) responden sin esperar el turno del agente.

El `directive` sólo lleva **folio, pieza y la liga de seguimiento** (foto/timelapse cuando la pieza está lista); nunca las iniciales, el teléfono ni el nombre. Se corta a 1000 caracteres (el límite de la API).

## 1. Pedir el client ID

El alta de clientes OAuth es manual mientras la API está en beta. Escribe a **hola@ghosty.studio** con:

- el nombre de la app (p. ej. «acp-agent-ui · avisos de pedidos»),
- el `redirect_uri` exacto que usarás para el primer login (p. ej. `http://localhost:8765/callback`; se compara exacto),
- los scopes: `agents:write` (el reply) y, si quieres consultar el tablero, `agents:read`,
- que es un cliente **confidencial** (backend) si quieres `client_secret`; si no, público con PKCE.

Te regresan el `client_id` (y el `client_secret` si es confidencial).

## 2. Obtener el primer refresh token (una vez)

Con la cuenta dueña del agente que contesta ese número de WhatsApp Business:

```sh
VERIFIER=$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 64)
CHALLENGE=$(printf %s "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 | tr '+/' '-_' | tr -d '=')
echo "https://www.ghosty.studio/oauth2/authorize?response_type=code&client_id=$CLIENT_ID&redirect_uri=http://localhost:8765/callback&scope=agents:write&state=$(openssl rand -hex 8)&code_challenge=$CHALLENGE&code_challenge_method=S256"
```

1. Abre esa liga, entra y acepta. El navegador vuelve a `http://localhost:8765/callback?code=…` (aunque la página no cargue, copia el `code` de la barra: vale **60 segundos**).
2. Canjéalo:

```sh
curl -s -X POST https://www.ghosty.studio/oauth2/token \
  -d grant_type=authorization_code -d code=EL_CODE \
  -d redirect_uri=http://localhost:8765/callback \
  -d client_id=$CLIENT_ID -d code_verifier=$VERIFIER
  # cliente confidencial: -d client_secret=$CLIENT_SECRET
```

3. Del JSON toma `refresh_token` y ponlo en `GHOSTY_OAUTH_REFRESH_TOKEN` del servidor (secreto del despliegue, nunca en el repo). El `access_token` no hace falta.

## 3. Variables de entorno

| Variable | Para qué |
|---|---|
| `GHOSTY_NOTIFY_MODE` | `board-reply` para este modo. Sin ella, turno de partner. |
| `GHOSTY_AGENT_ID` | Id del agente que contesta el número de WhatsApp Business (`ghosty agents` o `GET /api/v2/me/agents`). |
| `GHOSTY_OAUTH_CLIENT_ID` | El `client_id` del paso 1. |
| `GHOSTY_OAUTH_CLIENT_SECRET` | Sólo si el cliente es confidencial. |
| `GHOSTY_OAUTH_REFRESH_TOKEN` | El primer refresh token (paso 2). Sólo **siembra**: ver abajo. |
| `GHOSTY_API_URL` | Opcional, default `https://www.ghosty.studio`. |

## Cómo se maneja el token

- El access token dura 1 hora: se pide a `POST /oauth2/token` con `grant_type=refresh_token` y se guarda **en memoria** hasta un minuto antes de caducar.
- El refresh token dura 90 días y **rota en cada uso**: el nuevo se guarda en la base de pedidos (`PEY_DB`, tabla `ghosty_oauth`, archivo 0600) antes de usar el access token. La base manda sobre `GHOSTY_OAUTH_REFRESH_TOKEN`, que sólo se lee mientras la tabla está vacía. Nunca se escribe en logs.
- Un solo refresco a la vez: reusar un refresh token ya rotado revoca la familia entera.
- Si el servidor queda sin avisar 90 días, el refresh token caduca (`400 invalid_grant` en el log): repite el paso 2 y borra la fila (`DELETE FROM ghosty_oauth`) para que tome el nuevo de env.

## Errores

| Respuesta | Qué pasa |
|---|---|
| `401` | Refresca el token y reintenta **una sola vez**. |
| `409 reply_failed` | Queda en el log con la causa: no es WhatsApp Business, el número no tiene agente o lo contesta otro, o ya hay una respuesta en camino. No se reintenta. |
| `403` / `404` | Falta el scope `agents:write`, el agente no es de la cuenta del token o no existe la conversación. Queda en el log. |

En todos los casos el pedido o el trabajo de impresión no cambian: sólo el aviso falla.
