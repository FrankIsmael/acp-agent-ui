---
smoke:
  - POST /api/pedidos/web {"pieza":"llavero","iniciales":"GH"}
  - POST /mcp {"jsonrpc":"2.0","id":1,"method":"tools/list"}
---

Pasos de la prueba en vivo: el pedido público de la página /pedido (respaldo si WhatsApp está caído) y el servidor MCP de pedidos (sin token responde 401, o 503 si no hay MCP_TOKEN).
