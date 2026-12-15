import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fastStart } from '../bin/build-model.mjs';

const START = [
  ';=====printer start sound ===================',
  'M1006 S1',
  ';=====printer start sound ===================',
  'G28 X T300',
  'G28 Z P0 T400',
  'M972 S19 P0 T5000 ;plate type detection',
  'M620 S0A',
  ';===== auto extrude cali start =========================',
  'M1002 judge_flag extrude_cali_flag',
  ';===== mech mode sweep start =====',
  'M970.3 Q1 A5 K0 O1',
  ';===== bed leveling ==================================',
  'G29 A1 X109 Y112 I37 J31',
  'M109 S250 ; calor de la calibración, se va con el corte',
  ';===== bed leveling end ================================',
  'M104 S220 A',
  'M190 S55',
  'M109 S220 ; calor de la purga, tiene que quedarse',
  'G130 O0 X100 Y-0.2 Z0.6 F4.36536 L40 E12 D4',
].join('\n');

test('arranque rápido: sin nivelar, barrido ni sonido; conserva referenciado, detección, AMS, calor y purga', () => {
  const g = fastStart(START);
  for (const gone of ['M1006', 'G29 A1', 'M970.3', 'extrude_cali_flag', 'M109 S250']) assert.ok(!g.includes(gone), gone);
  for (const kept of ['G28 X', 'G28 Z', 'M972 S19', 'M620 S0A', 'G29.2 S1', 'M104 S220', 'M109 S220', 'G130 O0']) assert.ok(g.includes(kept), kept);
});

test('arranque rápido: si cambia el G-code de la P2S falla en vez de laminar algo a medias', () => {
  assert.throws(() => fastStart('G28\nG29 A1\n'), /arranque rápido/);
});
