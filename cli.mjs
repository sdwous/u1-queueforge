#!/usr/bin/env node
// U1 QueueForge CLI — analyse G-code / 3MF jobs and plan a multi-job
// queue for one Snapmaker U1 (4 toolheads) with the fewest spool swaps.
//
//   node cli.mjs job1.gcode job2.3mf [more files…]
//   node cli.mjs --json --price 22 --loaded "PLA #FF0000,PLA #000000" *.gcode
//   node cli.mjs --spool "PLA #FF0000=420" queue/*.gcode
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { parseGcode, parse3mfEntries, jobFromAnalysis, optimizeQueue, queueReportMarkdown, formatDuration } from './src/analyzer.js';

const args = process.argv.slice(2);
const opts = { pricePerKg: 20, loaded: [], spoolRemaining: {}, gapMinutes: 5 };
let json = false, markdown = false;
const files = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--json') json = true;
  else if (a === '--markdown') markdown = true;
  else if (a === '--price') opts.pricePerKg = parseFloat(args[++i]);
  else if (a === '--gap') opts.gapMinutes = parseFloat(args[++i]);
  else if (a === '--start') opts.startTime = args[++i];
  else if (a === '--loaded') opts.loaded = args[++i].split(',').map(s => s.trim() || null);
  else if (a === '--spool') {
    const [key, grams] = args[++i].split('=');
    opts.spoolRemaining[key.trim().toUpperCase()] = parseFloat(grams);
  } else if (a === '--help' || a === '-h') {
    console.log('Usage: node cli.mjs [--json|--markdown] [--price $/kg] [--gap minutes]\n' +
      '                    [--loaded "PLA #FF0000,PLA #000000"] [--spool "PLA #FF0000=420"]\n' +
      '                    [--start 2026-12-13T09:00] file.gcode|file.3mf […]');
    process.exit(0);
  } else files.push(a);
}
if (!files.length) { console.error('No input files. Try --help, or the samples/ folder.'); process.exit(2); }

// Minimal ZIP reader (stored + deflate) — enough for .3mf containers.
export function unzipTextEntries(buf) {
  const entries = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a zip/3MF file');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    if (/\.(config|model|xml|json|txt)$/i.test(name)) {
      try { entries[name] = (method === 8 ? inflateRawSync(comp) : comp).toString('utf8'); } catch { /* skip */ }
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

const jobs = files.map(f => {
  const buf = readFileSync(f);
  const analysis = /\.3mf$/i.test(f)
    ? parse3mfEntries(unzipTextEntries(buf), opts)
    : parseGcode(buf.toString('utf8'), opts);
  return jobFromAnalysis(basename(f), analysis);
});

const plan = optimizeQueue(jobs, opts);

if (json) {
  console.log(JSON.stringify({
    jobs: jobs.map(j => ({
      name: j.name, durationSec: j.durationSec, totalGrams: +j.totalGrams.toFixed(2),
      totalCost: +j.totalCost.toFixed(2), toolChanges: j.analysis.toolChanges,
      purgeGrams: +j.analysis.purgeGrams.toFixed(2), warnings: j.analysis.warnings,
      filaments: j.filaments,
    })),
    plan: {
      method: plan.method, totalSwaps: plan.totalSwaps, baselineSwaps: plan.baselineSwaps,
      savedSwaps: plan.savedSwaps, totalDurationSec: plan.totalDurationSec,
      totalGrams: +plan.totalGrams.toFixed(2), totalCost: +plan.totalCost.toFixed(2),
      finishTime: plan.finishTime,
      steps: plan.steps.map(s => ({
        job: s.job.name, assignment: s.assignment, swaps: s.swaps,
        start: s.start, end: s.end, runoutWarnings: s.runoutWarnings,
      })),
    },
  }, null, 2));
} else if (markdown) {
  console.log(queueReportMarkdown(plan));
} else {
  for (const j of jobs) {
    const a = j.analysis;
    console.log(`\n${j.name}  (${a.kind})`);
    console.log(`  time ${formatDuration(j.durationSec)} (${a.durationSource}) · ${j.totalGrams.toFixed(1)} g · $${j.totalCost.toFixed(2)}` +
      (a.toolChanges !== null ? ` · ${a.toolChanges} toolchanges` : '') +
      (a.purgeGrams ? ` · purge/tower ${a.purgeGrams.toFixed(1)} g (${(a.purgeShare * 100).toFixed(1)}%)` : ''));
    for (const t of a.tools) {
      console.log(`  T${t.index} ${t.type} ${t.color || ''} — ${t.grams.toFixed(1)} g, $${t.cost.toFixed(2)}` +
        (t.purgeGrams ? ` (purge ${t.purgeGrams.toFixed(1)} g)` : ''));
    }
    for (const w of a.warnings) console.log(`  ⚠ ${w}`);
  }
  console.log('\n' + queueReportMarkdown(plan));
}
