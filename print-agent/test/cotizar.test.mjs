import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { calcular, parseAlto, parseSliceInfo } from '../bin/cotizar.mjs';

const tarifas = JSON.parse(await readFile(new URL('../tarifas.ejemplo.json', import.meta.url), 'utf8'));

test('parseAlto toma la pieza más alta', () => {
  assert.equal(parseAlto('size_x = 9\nsize_z = 40.5\n[b]\nsize_z = 150.000000\n'), 150);
  assert.throws(() => parseAlto('nada'));
});

test('parseSliceInfo lee tiempo, peso y filamentos', () => {
  const info = parseSliceInfo(`<metadata key="prediction" value="26400"/>
    <metadata key="weight" value="114.6"/>
    <filament id="1" type="PLA" color="#84620D" used_m="36" used_g="108.1" />
    <filament id="2" type="PLA" color="#000000" used_m="2" used_g="6.6" />`);
  assert.equal(info.segundos, 26400);
  assert.equal(info.gramos, 114.6);
  assert.deepEqual(info.filamentos.map((f) => f.gramos), [108.1, 6.6]);
});

test('calcular reproduce la cotización de referencia', () => {
  const r = calcular({ gramos: 114.6, segundos: 26400 }, tarifas);
  assert.equal(Math.round(r.costo), 955);
  assert.equal(r.precio, 1440);
});

test('calcular aplica el precio mínimo', () => {
  assert.equal(calcular({ gramos: 1, segundos: 60 }, tarifas).precio, 500);
});
