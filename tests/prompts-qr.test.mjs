import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Regla de #28: tras el pago, el agente no reenvía el QR de ese pedido (Pey no lo cancela).
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('scripts/system-prompt.md: no reenviar el QR pagado, decir que ya está pagado, QR nuevo por pedido nuevo', () => {
  const s = read('scripts/system-prompt.md');
  assert.match(s, /## Paid orders: never resend the QR/);
  assert.match(s, /NEVER send that order's QR/);
  assert.match(s, /already paid and they\s+must not pay it again/);
  assert.match(s, /new order[\s\S]*own new QR/);
});

test('scripts/shop/system-prompt.md: misma regla en la sección de reglas duras', () => {
  const s = read('scripts/shop/system-prompt.md');
  const reglas = s.slice(s.indexOf('## Reglas duras'), s.indexOf('## Si te escribe el dueño'));
  assert.match(reglas, /nunca vuelvas a mandar el QR de ese pedido/);
  assert.match(reglas, /ya está pagado y que no lo vuelva a pagar/);
  assert.match(reglas, /pedido nuevo lleva su propio QR nuevo/);
});
