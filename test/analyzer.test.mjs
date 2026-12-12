import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseGcode, parse3mfEntries, jobFromAnalysis, optimizeQueue,
  bestAssignment, gramsFromMm, formatDuration,
} from '../src/analyzer.js';

const sample = n => readFileSync(new URL(`../samples/${n}`, import.meta.url), 'utf8');

test('parses Orca metadata: grams, colors, types, slicer time', () => {
  const a = parseGcode(sample('dragon-red-black.gcode'));
  assert.equal(a.tools.length, 2);
  assert.equal(a.tools[0].grams, 48.2);
  assert.equal(a.tools[0].color, '#FF2A2A');
  assert.equal(a.durationSec, 142 * 60);
  assert.equal(a.durationSource, 'slicer metadata');
  assert.equal(a.layers, 40);
});

test('counts toolchanges and prime-tower purge separately from part grams', () => {
  const a = parseGcode(sample('keychain-red-white-black.gcode'));
  assert.equal(a.tools.length, 3);
  assert.ok(a.toolChanges >= 100, `toolChanges=${a.toolChanges}`);
  assert.ok(a.purgeGrams > 0, 'purge detected');
  assert.ok(a.purgeShare > 0.01 && a.purgeShare < 0.2, `purgeShare=${a.purgeShare}`);
  for (const t of a.tools) assert.ok(t.partGrams < t.grams);
});

test('relative extrusion (M83) and absolute (M82+G92) agree', () => {
  const rel = parseGcode('M83\nT0\nG1 X10 Y0 E5 F3000\nG1 X20 Y0 E5 F3000\n');
  const abs = parseGcode('M82\nT0\nG92 E0\nG1 X10 Y0 E5 F3000\nG1 X20 Y0 E10 F3000\n');
  assert.equal(rel.tools[0].extrudeMm, 10);
  assert.equal(abs.tools[0].extrudeMm, 10);
  assert.ok(Math.abs(rel.tools[0].grams - gramsFromMm(10)) < 1e-9);
});

test('retractions do not count as filament used', () => {
  const a = parseGcode('M83\nT0\nG1 X10 E10 F3000\nG1 E-0.8 F1800\nG1 E0.8 F1800\n');
  assert.ok(Math.abs(a.tools[0].extrudeMm - 10.8) < 1e-9);
  assert.ok(Math.abs(a.tools[0].retractMm - 0.8) < 1e-9);
});

test('warns on >4 tools, over-temp and oversize', () => {
  const g = ['M83', 'M104 S320 T0', 'M140 S120',
    ...[0, 1, 2, 3, 4].map(t => `T${t}\nG1 X300 Y10 E5 F3000`)].join('\n');
  const a = parseGcode(g);
  assert.ok(a.warnings.some(w => w.includes('more than the U1')));
  assert.ok(a.warnings.some(w => w.includes('320')));
  assert.ok(a.warnings.some(w => w.includes('120')));
  assert.ok(a.warnings.some(w => w.includes('build volume')));
});

test('feedrate time estimate used when no slicer metadata', () => {
  const a = parseGcode('M83\nT0\nG1 X60 Y0 E2 F3600\n'); // 60mm at 60mm/s = 1s
  assert.ok(Math.abs(a.durationSec - 1) < 0.01);
  assert.match(a.durationSource, /feedrate/);
});

test('parses 3MF slice_info filaments and prediction', () => {
  const a = parse3mfEntries({
    'Metadata/slice_info.config':
      '<config><plate><metadata key="prediction" value="5400"/>' +
      '<filament id="1" type="PLA" color="#FF0000" used_m="12.5" used_g="37.2"/>' +
      '<filament id="2" type="PETG" color="#00FF00" used_m="3.0" used_g="9.1"/></plate></config>',
  });
  assert.equal(a.tools.length, 2);
  assert.ok(Math.abs(a.totalGrams - 46.3) < 1e-9);
  assert.equal(a.durationSec, 5400);
});

test('parses unsliced 3MF project_settings colors with a warning', () => {
  const a = parse3mfEntries({
    'Metadata/project_settings.config': JSON.stringify({
      filament_type: ['PLA', 'ABS'], filament_colour: ['#111111', '#EEEEEE'],
    }),
  });
  assert.equal(a.tools.length, 2);
  assert.ok(a.warnings.some(w => w.includes('unsliced')));
});

test('bestAssignment keeps already-loaded spools in place', () => {
  const job = { name: 'j', durationSec: 60, totalGrams: 10, totalCost: 0.2,
    filaments: [{ key: 'PLA #FF0000', grams: 8 }, { key: 'PLA #000000', grams: 2 }] };
  const r = bestAssignment(job, ['PLA #000000', null, 'PLA #FF0000', null]);
  assert.equal(r.swapCount, 0);
  assert.equal(r.assignment[2], 'PLA #FF0000');
  assert.equal(r.assignment[0], 'PLA #000000');
});

test('queue optimizer beats naive order on the sample set', () => {
  const names = ['dragon-red-black.gcode', 'vase-blue-white.gcode',
    'keychain-red-white-black.gcode', 'lamp-yellow-blue.gcode'];
  const jobs = names.map(n => jobFromAnalysis(n, parseGcode(sample(n))));
  const plan = optimizeQueue(jobs, { loaded: ['PLA #FF2A2A', 'PLA #111111', null, null] });
  assert.equal(plan.steps.length, 4);
  assert.ok(plan.totalSwaps <= plan.baselineSwaps,
    `optimized ${plan.totalSwaps} vs baseline ${plan.baselineSwaps}`);
  // Every job's filaments are on distinct toolheads.
  for (const s of plan.steps) {
    const keys = s.job.filaments.map(f => f.key);
    for (const k of keys) assert.ok(s.assignment.includes(k), `${k} assigned`);
  }
  assert.ok(plan.finishTime > plan.steps[0].start);
});

test('optimizer finds the known optimum for a crafted queue', () => {
  const mk = (name, keys) => ({ name, durationSec: 3600, totalGrams: 10, totalCost: 0.2,
    filaments: keys.map(key => ({ key, grams: 5 })) });
  // A{red,black} B{blue,white} C{red,white} D{black,blue}
  // Optimal chain reuses 2 spools each step after the first load: total 4+? swaps.
  const jobs = [mk('A', ['R', 'K']), mk('B', ['B', 'W']), mk('C', ['R', 'W']), mk('D', ['K', 'B'])];
  const plan = optimizeQueue(jobs, { loaded: [null, null, null, null] });
  // 4 distinct filaments fit in 4 slots: after first two jobs everything is loaded,
  // so optimum = 2 (first job) + 2 (second job adds the other pair) + 0 + 0 = 4.
  assert.equal(plan.totalSwaps, 4);
});

test('spool runout warning fires on cumulative depletion', () => {
  const jobs = ['dragon-red-black.gcode', 'keychain-red-white-black.gcode']
    .map(n => jobFromAnalysis(n, parseGcode(sample(n))));
  const plan = optimizeQueue(jobs, { spoolRemaining: { 'PLA #FF2A2A': 50 } });
  const warned = plan.steps.flatMap(s => s.runoutWarnings);
  assert.ok(warned.some(w => w.includes('#FF2A2A')), JSON.stringify(warned));
});

test('formatDuration', () => {
  assert.equal(formatDuration(3725), '1h 02m');
  assert.equal(formatDuration(125), '2m 05s');
  assert.equal(formatDuration(9), '9s');
});
