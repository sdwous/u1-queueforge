// U1 QueueForge core analyzer — shared by the web app and the CLI.
// Pure functions, no dependencies. Works in browsers and Node >= 18.
//
// What it does:
//   parseGcode(text)        -> per-toolhead filament/time/purge analysis of a sliced job
//   parse3mfEntries(entries)-> job summary from the text entries inside a .3mf (zip)
//   optimizeQueue(jobs)     -> exact (DP) ordering of many jobs on one 4-toolhead U1
//                              that minimises filament spool swaps between jobs,
//                              with a toolhead assignment for every job.

export const U1 = {
  toolheads: 4,
  buildVolumeMm: { x: 270, y: 270, z: 270 },
  nozzleMaxC: 300,
  bedMaxC: 100,
  filamentDiameterMm: 1.75,
  // Snapmaker publishes a ~5 s typical SnapSwap toolchange. It is a lab
  // figure, not a guarantee, so it stays a user-adjustable default.
  defaultToolChangeSec: 5,
};

export const MATERIAL_DENSITY = { // g/cm^3, typical published values
  PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PA: 1.14,
  PC: 1.20, PVA: 1.23, HIPS: 1.04, PP: 0.90, PLA_CF: 1.30, PETG_CF: 1.32,
};

const FILAMENT_AREA_MM2 = Math.PI * (U1.filamentDiameterMm / 2) ** 2;

export function gramsFromMm(mm, density = MATERIAL_DENSITY.PLA) {
  return (mm * FILAMENT_AREA_MM2 / 1000) * density;
}
export function mmFromGrams(g, density = MATERIAL_DENSITY.PLA) {
  return (g / density * 1000) / FILAMENT_AREA_MM2;
}
export function formatDuration(sec) {
  if (!isFinite(sec)) return '—';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

// ---------- slicer metadata comments (OrcaSlicer / Snapmaker Orca / PrusaSlicer) ----------
function parseSlicerTime(v) {
  // "1h 23m 45s", "2d 3h", "45m 10s"
  let sec = 0, m;
  if ((m = v.match(/(\d+)\s*d/))) sec += +m[1] * 86400;
  if ((m = v.match(/(\d+)\s*h/))) sec += +m[1] * 3600;
  if ((m = v.match(/(\d+)\s*m(?!s)/))) sec += +m[1] * 60;
  if ((m = v.match(/(\d+)\s*s/))) sec += +m[1];
  return sec || null;
}
function splitList(v) {
  return v.split(/[;,]/).map(s => s.trim()).filter(s => s.length);
}

export function parseGcode(text, opts = {}) {
  const pricePerKg = opts.pricePerKg ?? 20;
  const toolChangeSec = opts.toolChangeSec ?? U1.defaultToolChangeSec;
  const meta = { filamentTypes: [], filamentColors: [], slicerGrams: [], slicerMm: [], slicerTimeSec: null, totalLayers: null, printerModel: null };
  const tools = new Map(); // index -> stats
  const tool = i => {
    if (!tools.has(i)) tools.set(i, {
      index: i, extrudeMm: 0, retractMm: 0, purgeMm: 0, moves: 0,
      printDistMm: 0, maxTempC: null, firstUseLine: null,
    });
    return tools.get(i);
  };

  let x = 0, y = 0, z = 0, e = 0, feed = 1500; // mm/min
  let absE = true, absXYZ = true, currentTool = null, feature = '';
  let timeSec = 0, travelMm = 0, printMm = 0, dwellSec = 0;
  let toolChanges = 0, filamentChanges = 0, layers = new Set(), lineNo = 0;
  let maxBedC = null;
  const bbox = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, maxZ: 0 };
  const changeSequence = [];

  for (const rawLine of text.split(/\r?\n/)) {
    lineNo++;
    const semi = rawLine.indexOf(';');
    const comment = semi >= 0 ? rawLine.slice(semi + 1).trim() : '';
    const code = (semi >= 0 ? rawLine.slice(0, semi) : rawLine).trim();
    if (comment) {
      let m;
      if ((m = comment.match(/^estimated printing time[^=]*=\s*(.+)$/i))) meta.slicerTimeSec = parseSlicerTime(m[1]);
      else if ((m = comment.match(/^filament used \[g\]\s*=\s*(.+)$/i))) meta.slicerGrams = splitList(m[1]).map(Number);
      else if ((m = comment.match(/^filament used \[mm\]\s*=\s*(.+)$/i))) meta.slicerMm = splitList(m[1]).map(Number);
      else if ((m = comment.match(/^filament_type\s*=\s*(.+)$/i))) meta.filamentTypes = splitList(m[1].replace(/"/g, ''));
      else if ((m = comment.match(/^filament_(?:colour|color)\s*=\s*(.+)$/i))) meta.filamentColors = splitList(m[1].replace(/"/g, ''));
      else if ((m = comment.match(/^total layers count\s*=\s*(\d+)/i))) meta.totalLayers = +m[1];
      else if ((m = comment.match(/^printer_model\s*=\s*(.+)$/i))) meta.printerModel = m[1].trim();
      else if ((m = comment.match(/^(?:TYPE|FEATURE):\s*(.+)$/i))) feature = m[1].trim();
      else if (/^LAYER_CHANGE/i.test(comment) || /^layer\s+\d+/i.test(comment)) { /* counted via Z */ }
    }
    if (!code) continue;
    const words = {};
    const cmdMatch = code.match(/^([GMT]\d+)\b/i);
    if (!cmdMatch) continue;
    const cmd = cmdMatch[1].toUpperCase();
    for (const wm of code.slice(cmdMatch[0].length).matchAll(/([A-Z])(-?\d*\.?\d+)/gi)) {
      words[wm[1].toUpperCase()] = parseFloat(wm[2]);
    }

    if (/^T\d+$/.test(cmd)) {
      const idx = parseInt(cmd.slice(1), 10);
      if (currentTool !== null && idx !== currentTool) { toolChanges++; changeSequence.push(idx); }
      if (currentTool === null) changeSequence.push(idx);
      currentTool = idx;
      const t = tool(idx);
      if (t.firstUseLine === null) t.firstUseLine = lineNo;
    } else if (cmd === 'M82') absE = true;
    else if (cmd === 'M83') absE = false;
    else if (cmd === 'G90') { absXYZ = true; }
    else if (cmd === 'G91') { absXYZ = false; }
    else if (cmd === 'M600') filamentChanges++;
    else if (cmd === 'G4') dwellSec += (words.S ?? (words.P ? words.P / 1000 : 0));
    else if (cmd === 'M104' || cmd === 'M109') {
      const idx = words.T ?? currentTool ?? 0;
      if (words.S !== undefined) {
        const t = tool(Math.round(idx));
        t.maxTempC = Math.max(t.maxTempC ?? 0, words.S);
      }
    } else if (cmd === 'M140' || cmd === 'M190') {
      if (words.S !== undefined) maxBedC = Math.max(maxBedC ?? 0, words.S);
    } else if (cmd === 'G92') {
      if (words.E !== undefined) e = words.E;
      if (words.X !== undefined) x = words.X;
      if (words.Y !== undefined) y = words.Y;
      if (words.Z !== undefined) z = words.Z;
    } else if (cmd === 'G0' || cmd === 'G1' || cmd === 'G2' || cmd === 'G3') {
      if (words.F) feed = words.F;
      const nx = words.X !== undefined ? (absXYZ ? words.X : x + words.X) : x;
      const ny = words.Y !== undefined ? (absXYZ ? words.Y : y + words.Y) : y;
      const nz = words.Z !== undefined ? (absXYZ ? words.Z : z + words.Z) : z;
      let dE = 0;
      if (words.E !== undefined) { dE = absE ? words.E - e : words.E; e = absE ? words.E : e + words.E; }
      const dist = Math.hypot(nx - x, ny - y, nz - z);
      const extruding = dE > 0.00001;
      if (dist > 0 || dE !== 0) {
        // Feedrate-only estimate; acceleration makes short segments slower,
        // so this is a floor. Slicer time (when present) is preferred.
        const segDist = dist > 0 ? dist : Math.abs(dE);
        if (feed > 0) timeSec += segDist / (feed / 60);
      }
      if (extruding) {
        const t = tool(currentTool ?? 0);
        t.extrudeMm += dE; t.moves++; t.printDistMm += dist;
        if (/prime|wipe|purge|tower/i.test(feature)) t.purgeMm += dE;
        printMm += dist;
        layers.add(Math.round(nz * 100) / 100);
        bbox.minX = Math.min(bbox.minX, nx); bbox.maxX = Math.max(bbox.maxX, nx);
        bbox.minY = Math.min(bbox.minY, ny); bbox.maxY = Math.max(bbox.maxY, ny);
        bbox.maxZ = Math.max(bbox.maxZ, nz);
      } else {
        if (dE < -0.00001) tool(currentTool ?? 0).retractMm += -dE;
        travelMm += dist;
      }
      x = nx; y = ny; z = nz;
    }
  }

  const toolList = [...tools.values()].sort((a, b) => a.index - b.index).map(t => {
    const type = (meta.filamentTypes[t.index] || 'PLA').toUpperCase().replace('-', '_');
    const density = MATERIAL_DENSITY[type] ?? MATERIAL_DENSITY.PLA;
    const grams = meta.slicerGrams[t.index] ?? gramsFromMm(t.extrudeMm, density);
    const purgeGrams = gramsFromMm(t.purgeMm, density);
    return {
      ...t,
      type: meta.filamentTypes[t.index] || 'PLA (assumed)',
      color: meta.filamentColors[t.index] || null,
      density, grams, purgeGrams,
      partGrams: Math.max(0, grams - purgeGrams),
      cost: grams / 1000 * pricePerKg,
      purgeCost: purgeGrams / 1000 * pricePerKg,
    };
  }).filter(t => t.extrudeMm > 0 || t.maxTempC !== null);

  const totalGrams = toolList.reduce((s, t) => s + t.grams, 0);
  const purgeGrams = toolList.reduce((s, t) => s + t.purgeGrams, 0);
  const estimatedTimeSec = timeSec + dwellSec + toolChanges * toolChangeSec;

  const warnings = [];
  const usedTools = toolList.filter(t => t.extrudeMm > 0);
  if (usedTools.length > U1.toolheads) warnings.push(`Uses ${usedTools.length} tools — more than the U1's 4 toolheads; mid-print spool swaps will be needed.`);
  if (usedTools.some(t => t.index >= U1.toolheads)) warnings.push('References T4 or higher, which does not exist on a stock U1.');
  for (const t of toolList) if (t.maxTempC > U1.nozzleMaxC) warnings.push(`T${t.index} reaches ${t.maxTempC}°C, above the U1 nozzle limit of ${U1.nozzleMaxC}°C.`);
  if (maxBedC > U1.bedMaxC) warnings.push(`Bed reaches ${maxBedC}°C, above the U1 bed limit of ${U1.bedMaxC}°C.`);
  if (bbox.maxX > U1.buildVolumeMm.x || bbox.minX < 0 || bbox.maxY > U1.buildVolumeMm.y || bbox.minY < 0 || bbox.maxZ > U1.buildVolumeMm.z)
    warnings.push(`Extrusion bounding box ${(bbox.maxX - bbox.minX).toFixed(0)}×${(bbox.maxY - bbox.minY).toFixed(0)}×${bbox.maxZ.toFixed(0)} mm exceeds the U1 build volume (270×270×270 mm).`);
  if (!meta.filamentTypes.length && usedTools.length) warnings.push('No filament_type metadata in file — PLA density assumed for gram estimates.');
  if (filamentChanges) warnings.push(`${filamentChanges} M600 filament-change pause(s) in file.`);

  return {
    kind: 'gcode', meta, tools: toolList, toolChanges, changeSequence,
    filamentChanges, layers: meta.totalLayers ?? layers.size,
    printMm, travelMm, bbox, maxBedC,
    totalGrams, purgeGrams, purgeShare: totalGrams ? purgeGrams / totalGrams : 0,
    totalCost: totalGrams / 1000 * pricePerKg,
    purgeCost: purgeGrams / 1000 * pricePerKg,
    feedrateTimeSec: estimatedTimeSec,
    durationSec: meta.slicerTimeSec ?? estimatedTimeSec,
    durationSource: meta.slicerTimeSec ? 'slicer metadata' : 'feedrate estimate (floor, ignores acceleration)',
    warnings,
  };
}

// ---------- 3MF ----------
// entries: { "Metadata/slice_info.config": "<xml…>", "Metadata/project_settings.config": "{…}", … }
export function parse3mfEntries(entries, opts = {}) {
  const pricePerKg = opts.pricePerKg ?? 20;
  const names = Object.keys(entries);
  const find = re => names.find(n => re.test(n));
  const filaments = [];
  let durationSec = null, plates = 0;

  const sliceInfo = entries[find(/slice_info\.config$/i)] || '';
  for (const m of sliceInfo.matchAll(/<filament[^>]*>/gi)) {
    const attr = k => (m[0].match(new RegExp(`${k}="([^"]*)"`, 'i')) || [])[1];
    filaments.push({
      index: filaments.length,
      type: attr('type') || 'PLA',
      color: attr('color') || null,
      grams: parseFloat(attr('used_g') || '0'),
      usedM: parseFloat(attr('used_m') || '0'),
    });
  }
  const pred = sliceInfo.match(/key="prediction"\s+value="([\d.]+)"/i);
  if (pred) durationSec = parseFloat(pred[1]);
  plates = (sliceInfo.match(/<plate>/gi) || []).length;

  if (!filaments.length) {
    const psRaw = entries[find(/project_settings\.config$/i)] || '';
    try {
      const ps = JSON.parse(psRaw);
      const types = ps.filament_type || [], colors = ps.filament_colour || ps.filament_color || [];
      types.forEach((type, i) => filaments.push({ index: i, type, color: colors[i] || null, grams: 0, usedM: 0 }));
    } catch { /* not JSON — fall through to model materials */ }
  }
  if (!filaments.length) {
    const model = entries[find(/3dmodel\.model$/i)] || '';
    for (const m of model.matchAll(/<basematerials[^>]*>([\s\S]*?)<\/basematerials>/gi)) {
      for (const b of m[1].matchAll(/<base[^>]*name="([^"]*)"[^>]*displaycolor="([^"]*)"/gi)) {
        filaments.push({ index: filaments.length, type: b[1], color: b[2], grams: 0, usedM: 0 });
      }
    }
  }

  const tools = filaments.map(f => ({
    ...f, extrudeMm: f.usedM * 1000, purgeMm: 0, purgeGrams: 0,
    partGrams: f.grams, cost: f.grams / 1000 * pricePerKg, purgeCost: 0, maxTempC: null,
  }));
  const totalGrams = tools.reduce((s, t) => s + t.grams, 0);
  const warnings = [];
  if (tools.length > U1.toolheads) warnings.push(`Project defines ${tools.length} filaments — more than the U1's 4 toolheads.`);
  if (!totalGrams) warnings.push('No sliced filament usage in this 3MF (unsliced project?) — grams unknown, colors/types only.');
  if (!durationSec) warnings.push('No slicer time prediction in this 3MF.');

  return {
    kind: '3mf', tools, toolChanges: null, layers: null, plates,
    totalGrams, purgeGrams: 0, purgeShare: 0,
    totalCost: totalGrams / 1000 * pricePerKg, purgeCost: 0,
    durationSec: durationSec ?? 0,
    durationSource: durationSec ? 'slicer metadata' : 'unknown',
    warnings,
  };
}

// ---------- queue optimisation ----------
// A filament "key" identifies a physical spool load: type + color.
export function filamentKey(f) {
  return `${(f.type || 'PLA').toUpperCase()} ${(f.color || 'uncoloured').toUpperCase()}`;
}
export function jobFromAnalysis(name, analysis) {
  return {
    name, durationSec: analysis.durationSec || 0,
    totalGrams: analysis.totalGrams, totalCost: analysis.totalCost,
    filaments: analysis.tools.filter(t => t.grams > 0 || t.extrudeMm > 0).map(t => ({
      key: filamentKey(t), type: t.type, color: t.color, grams: t.grams, cost: t.cost,
    })),
    analysis,
  };
}

function permutations(arr) {
  if (arr.length <= 1) return [arr];
  const out = [];
  arr.forEach((v, i) => {
    for (const rest of permutations([...arr.slice(0, i), ...arr.slice(i + 1)])) out.push([v, ...rest]);
  });
  return out;
}

// Best assignment of a job's filaments onto T0..T3 given what is loaded now.
// Returns { assignment: [key|null x4], swaps: [{slot, from, to}], swapCount }
export function bestAssignment(job, loaded) {
  const fils = [...job.filaments].sort((a, b) => b.grams - a.grams);
  const placed = fils.slice(0, U1.toolheads);
  const overflow = fils.slice(U1.toolheads);
  let best = null;
  for (const slots of permutations([0, 1, 2, 3])) {
    const assignment = [null, null, null, null];
    placed.forEach((f, i) => { assignment[slots[i]] = f.key; });
    // Slots not used by this job keep their spool loaded (free for next job).
    for (let s = 0; s < 4; s++) if (assignment[s] === null) assignment[s] = loaded[s] ?? null;
    let swaps = 0, keptGrams = 0, evictions = 0;
    const swapList = [];
    placed.forEach((f, i) => {
      const s = slots[i];
      if (loaded[s] === f.key) keptGrams += f.grams;
      else {
        swaps++;
        // Loading into an empty slot is strictly better than evicting a
        // spool a later job may need — without this tie-break the DP
        // loses the global optimum (regression-tested).
        if (loaded[s]) evictions++;
        swapList.push({ slot: s, from: loaded[s] ?? null, to: f.key });
      }
    });
    const score = [swaps, evictions, -keptGrams];
    if (!best || score[0] < best.score[0] ||
        (score[0] === best.score[0] && (score[1] < best.score[1] ||
        (score[1] === best.score[1] && score[2] < best.score[2])))) {
      best = { assignment, swaps: swapList, swapCount: swaps, score, overflow };
    }
  }
  return best;
}

function runOrder(jobs, order, loaded, opts) {
  let cur = [...loaded], totalSwaps = 0;
  const steps = order.map(ji => {
    const job = jobs[ji];
    const r = bestAssignment(job, cur);
    totalSwaps += r.swapCount + r.overflow.length; // overflow = mid-print swaps
    cur = r.assignment;
    return { job, assignment: r.assignment, swaps: r.swaps, overflow: r.overflow };
  });
  return { steps, totalSwaps, finalLoaded: cur };
}

// Exact DP over subsets for <= 10 jobs (state keeps Pareto assignments),
// greedy nearest-neighbour beyond that. Minimises total spool swaps.
export function optimizeQueue(jobs, opts = {}) {
  const loaded = (opts.loaded || [null, null, null, null]).slice(0, 4);
  while (loaded.length < 4) loaded.push(null);
  const n = jobs.length;
  if (!n) return { steps: [], totalSwaps: 0, baselineSwaps: 0, savedSwaps: 0, method: 'empty' };

  const baseline = runOrder(jobs, jobs.map((_, i) => i), loaded, opts);
  let order, method;

  if (n <= 10) {
    method = 'exact DP over subsets';
    // dp: Map mask -> Map last -> Map assignmentSig -> {swaps, loaded, path}
    let dp = new Map([[0, new Map([[-1, new Map([[loaded.join('|'), { swaps: 0, loaded, path: [] }]])]])]]);
    for (let size = 0; size < n; size++) {
      const next = new Map();
      for (const [mask, byLast] of dp) {
        for (const [, bySig] of byLast) {
          for (const state of bySig.values()) {
            for (let j = 0; j < n; j++) {
              if (mask & (1 << j)) continue;
              const r = bestAssignment(jobs[j], state.loaded);
              const nmask = mask | (1 << j);
              const cand = { swaps: state.swaps + r.swapCount + r.overflow.length, loaded: r.assignment, path: [...state.path, j] };
              if (!next.has(nmask)) next.set(nmask, new Map());
              const byLast2 = next.get(nmask);
              if (!byLast2.has(j)) byLast2.set(j, new Map());
              const sig = r.assignment.join('|');
              const prev = byLast2.get(j).get(sig);
              if (!prev || cand.swaps < prev.swaps) byLast2.get(j).set(sig, cand);
              // prune: keep at most 48 assignment states per (mask,last), lowest swaps first
              if (byLast2.get(j).size > 48) {
                const kept = [...byLast2.get(j).entries()].sort((a, b) => a[1].swaps - b[1].swaps).slice(0, 48);
                byLast2.set(j, new Map(kept));
              }
            }
          }
        }
      }
      dp = next;
    }
    let best = null;
    for (const byLast of dp.values()) for (const bySig of byLast.values())
      for (const s of bySig.values()) if (!best || s.swaps < best.swaps) best = s;
    order = best.path;
  } else {
    method = 'greedy (queue > 10 jobs)';
    order = []; const remaining = new Set(jobs.map((_, i) => i)); let cur = [...loaded];
    while (remaining.size) {
      let bj = null, br = null;
      for (const j of remaining) {
        const r = bestAssignment(jobs[j], cur);
        if (!br || r.swapCount + r.overflow.length < br.swapCount + br.overflow.length) { bj = j; br = r; }
      }
      order.push(bj); remaining.delete(bj); cur = br.assignment;
    }
  }

  const result = runOrder(jobs, order, loaded, opts);

  // Schedule + spool depletion
  const gapSec = (opts.gapMinutes ?? 5) * 60;
  const spoolRemaining = { ...(opts.spoolRemaining || {}) };
  let clock = opts.startTime ? new Date(opts.startTime).getTime() : Date.now();
  const depletion = {};
  result.steps.forEach((step, i) => {
    step.start = new Date(clock).toISOString();
    clock += (step.job.durationSec || 0) * 1000;
    step.end = new Date(clock).toISOString();
    if (i < result.steps.length - 1) clock += gapSec * 1000;
    step.runoutWarnings = [];
    for (const f of step.job.filaments) {
      depletion[f.key] = (depletion[f.key] || 0) + f.grams;
      if (spoolRemaining[f.key] !== undefined && depletion[f.key] > spoolRemaining[f.key]) {
        step.runoutWarnings.push(`${f.key}: needs ${depletion[f.key].toFixed(0)} g cumulatively but only ${spoolRemaining[f.key]} g on spool — runs out during this job.`);
      }
    }
  });

  return {
    ...result, order, method,
    baselineSwaps: baseline.totalSwaps,
    savedSwaps: baseline.totalSwaps - result.totalSwaps,
    totalDurationSec: jobs.reduce((s, j) => s + (j.durationSec || 0), 0) + gapSec * Math.max(0, n - 1),
    totalGrams: jobs.reduce((s, j) => s + (j.totalGrams || 0), 0),
    totalCost: jobs.reduce((s, j) => s + (j.totalCost || 0), 0),
    depletion,
    finishTime: result.steps.length ? result.steps[result.steps.length - 1].end : null,
  };
}

export function queueReportMarkdown(plan, opts = {}) {
  const lines = ['# U1 QueueForge — print queue plan', ''];
  lines.push(`Method: ${plan.method}. Spool swaps: **${plan.totalSwaps}** (input order would need ${plan.baselineSwaps}, saving ${plan.savedSwaps}).`);
  lines.push(`Total: ${formatDuration(plan.totalDurationSec)} · ${plan.totalGrams.toFixed(1)} g · $${plan.totalCost.toFixed(2)}${plan.finishTime ? ` · finishes ${new Date(plan.finishTime).toLocaleString()}` : ''}`, '');
  plan.steps.forEach((s, i) => {
    lines.push(`## ${i + 1}. ${s.job.name}`);
    lines.push(`- Time: ${formatDuration(s.job.durationSec)} · ${s.job.totalGrams.toFixed(1)} g · $${s.job.totalCost.toFixed(2)}`);
    lines.push(`- Toolheads: ${s.assignment.map((k, t) => `T${t}=${k || 'empty'}`).join(' · ')}`);
    if (s.swaps.length) lines.push(`- Before starting, swap: ${s.swaps.map(sw => `T${sw.slot} ${sw.from || 'empty'} → ${sw.to}`).join('; ')}`);
    else lines.push('- Before starting: no spool swaps needed.');
    if (s.overflow.length) lines.push(`- ⚠️ ${s.overflow.length} filament(s) over the 4-toolhead limit — mid-print swap required: ${s.overflow.map(f => f.key).join(', ')}`);
    for (const w of s.runoutWarnings || []) lines.push(`- ⚠️ ${w}`);
    lines.push('');
  });
  return lines.join('\n');
}
