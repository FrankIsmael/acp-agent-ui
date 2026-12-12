# Avisos al cliente en su chat de WhatsApp Business

Cuando Pey confirma el pago (webhook) y cuando la impresora termina, el servidor le pide al agente
de Ghosty que retome la conversación del cliente y le escriba por el mismo número de WhatsApp
Business conectado en Sales.

```
Pey ──webhook──▶ servidor ──POST /api/v2/agents/{id}/board/conversations/{ref}/reply──▶ Ghosty ──▶ WhatsApp del cliente
                             { "directive": "Avísale al cliente…: «Pago confirmado…»" }
```

- `ref` es el `ghostyRef` que el agente mandó al crear el pedido. Ghosty acepta el id de tarjeta,
  la sesión (`wa:<teléfono>`), el folio o el teléfono.
- El webhook responde a Pey sin esperar: la llamada a Ghosty espera a que termine el turno del
  agente y corre en segundo plano.
- Un 409 `reply_failed` quiere decir que ese agente no atiende el número o que la referencia no existe.

## Configuración

1. Pide un client ID OAuth2 (PKCE, scope `agents:write`) a hola@ghosty.studio. Durante la beta se
   emiten a mano.
2. Obtén el primer refresh token con el flujo `authorization_code` + PKCE
   (`GET /oauth2/authorize` → `POST /oauth2/token`); ver
   <https://www.ghosty.studio/docs/api/autenticacion>.
3. Variables de entorno (en el servidor, nunca en el repo):

   | Variable | Valor |
   | --- | --- |
   | `GHOSTY_NOTIFY_MODE` | `board-reply` |
   | `GHOSTY_AGENT_ID` | id del agente que atiende el WhatsApp (el de Ghosty Studio → Agentes) |
   | `GHOSTY_OAUTH_CLIENT_ID` | el client ID del paso 1 |
   | `GHOSTY_OAUTH_CLIENT_SECRET` | sólo si Ghosty te dio uno |
   | `GHOSTY_OAUTH_REFRESH_TOKEN` | el del paso 2; sólo se lee la primera vez |

El refresh token dura 90 días y rota en cada canje: el servidor guarda el nuevo en la tabla
`app_settings` de `PEY_DB` y ya no vuelve a leer la variable. Si la base se pierde o el token
caduca, repite el paso 2 y reinicia con la variable nueva (después de borrar la fila
`ghosty_oauth_refresh_token`).

Sin `GHOSTY_NOTIFY_MODE`, el aviso sigue usando el turno de partner (`GHOSTY_NOTIFY_URL`), como antes.

## Pendiente de confirmar con Ghosty

- Que `reply` escriba al cliente aunque no tenga un mensaje pendiente (ya le contestaron con el QR).
- El formato exacto de `ref` por teléfono (con o sin 52).
- Si aplica la ventana de 24 h de WhatsApp (el aviso de impresión puede llegar más tarde).
