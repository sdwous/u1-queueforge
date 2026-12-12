import {
  parseGcode, parse3mfEntries, jobFromAnalysis, optimizeQueue,
  queueReportMarkdown, formatDuration,
} from './analyzer.js';

const $ = id => document.getElementById(id);
const jobs = [];
let lastPlan = null;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const colorDot = color => `<span class="dot" style="background:${/^#[0-9a-f]{3,8}$/i.test(color || '') ? color : '#888'}"></span>`;

// Minimal ZIP reader for .3mf (stored + deflate via DecompressionStream).
async function unzipTextEntries(buf) {
  const view = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= 0; i--) if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip/3MF file');
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const entries = {};
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = dec.decode(new Uint8Array(buf, off + 46, nameLen));
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    if (/\.(config|model|xml|json|txt)$/i.test(name)) {
      const comp = new Uint8Array(buf, start, compSize);
      try {
        if (method === 8) {
          const stream = new Blob([comp]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
          entries[name] = await new Response(stream).text();
        } else entries[name] = dec.decode(comp);
      } catch { /* skip unreadable entry */ }
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function settings() {
  const spoolRemaining = {};
  for (const line of $('spools').value.split('\n')) {
    const m = line.match(/^\s*(.+?)\s*=\s*([\d.]+)\s*$/);
    if (m) spoolRemaining[m[1].trim().toUpperCase()] = parseFloat(m[2]);
  }
  return {
    pricePerKg: parseFloat($('price').value) || 20,
    gapMinutes: parseFloat($('gap').value) || 0,
    startTime: $('start').value || undefined,
    loaded: [0, 1, 2, 3].map(i => $('loaded' + i).value.trim().toUpperCase() || null),
    spoolRemaining,
  };
}

// Re-analyse from stored raw inputs so price changes apply instantly.
const rawJobs = []; // {name, kind, text|entries}
function rebuild() {
  const opts = settings();
  jobs.length = 0;
  for (const r of rawJobs) {
    const analysis = r.kind === '3mf' ? parse3mfEntries(r.entries, opts) : parseGcode(r.text, opts);
    jobs.push(jobFromAnalysis(r.name, analysis));
  }
  render(opts);
}

function render(opts) {
  $('jobsSection').hidden = !jobs.length;
  $('planSection').hidden = !jobs.length;
  $('jobCount').textContent = jobs.length ? `(${jobs.length})` : '';
  $('jobs').innerHTML = jobs.map((j, i) => {
    const a = j.analysis;
    const total = Math.max(1, j.totalGrams);
    return `<div class="job">
      <button class="remove" data-remove="${i}" title="Remove job">✕</button>
      <h3>${esc(j.name)}</h3>
      <div class="meta">${a.kind.toUpperCase()} · ${formatDuration(j.durationSec)} (${esc(a.durationSource)}) ·
        ${j.totalGrams.toFixed(1)} g · $${j.totalCost.toFixed(2)}${a.toolChanges !== null ? ` · ${a.toolChanges} toolchanges` : ''}${a.layers ? ` · ${a.layers} layers` : ''}${a.purgeGrams ? ` · purge/tower ${a.purgeGrams.toFixed(1)} g (${(a.purgeShare * 100).toFixed(1)}%, $${a.purgeCost.toFixed(2)})` : ''}</div>
      <div class="tools">${a.tools.map(t => `<span class="chip">${colorDot(t.color)}T${t.index} ${esc(t.type)} ${esc(t.color || '')} — ${t.grams.toFixed(1)} g${t.purgeGrams ? ` (purge ${t.purgeGrams.toFixed(1)} g)` : ''}</span>`).join('')}</div>
      <div class="bar">${a.tools.map(t => `<i style="width:${(t.grams / total * 100).toFixed(1)}%;background:${/^#[0-9a-f]{3,8}$/i.test(t.color || '') ? t.color : '#888'}"></i>`).join('')}</div>
      ${a.warnings.map(w => `<div class="warn">⚠ ${esc(w)}</div>`).join('')}
    </div>`;
  }).join('');
  document.querySelectorAll('[data-remove]').forEach(b => b.onclick = () => { rawJobs.splice(+b.dataset.remove, 1); rebuild(); });

  if (!jobs.length) { lastPlan = null; return; }
  const plan = optimizeQueue(jobs, opts);
  lastPlan = plan;
  $('planSummary').innerHTML = `<div class="summary">
    <div><b>${plan.totalSwaps}</b><span>spool swaps (input order: ${plan.baselineSwaps}${plan.savedSwaps ? `, saves ${plan.savedSwaps}` : ''})</span></div>
    <div><b>${formatDuration(plan.totalDurationSec)}</b><span>total queue time incl. gaps</span></div>
    <div><b>${plan.totalGrams.toFixed(0)} g</b><span>filament · $${plan.totalCost.toFixed(2)}</span></div>
    <div><b>${plan.finishTime ? new Date(plan.finishTime).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '—'}</b><span>queue finishes</span></div>
  </div><p class="hint">Method: ${esc(plan.method)}.</p>`;
  $('plan').innerHTML = plan.steps.map((s, i) => `<div class="step">
    <h3>${i + 1}. ${esc(s.job.name)}</h3>
    <div class="meta">${new Date(s.start).toLocaleString()} → ${new Date(s.end).toLocaleTimeString()} · ${formatDuration(s.job.durationSec)} · ${s.job.totalGrams.toFixed(1)} g · $${s.job.totalCost.toFixed(2)}</div>
    <div class="slots">${s.assignment.map((k, t) => `<div class="slot"><b>T${t}</b> ${k ? esc(k) : '<span class="meta">empty</span>'}</div>`).join('')}</div>
    ${s.swaps.length
      ? `<div class="swap">⇄ Before starting, swap: ${s.swaps.map(sw => `T${sw.slot} ${esc(sw.from || 'empty')} → ${esc(sw.to)}`).join(' · ')}</div>`
      : '<div class="noswap">✓ No spool swaps needed — just press print.</div>'}
    ${s.overflow.length ? `<div class="warn">⚠ ${s.overflow.length} filament(s) over the 4-toolhead limit — mid-print swap: ${s.overflow.map(f => esc(f.key)).join(', ')}</div>` : ''}
    ${(s.runoutWarnings || []).map(w => `<div class="warn">⚠ ${esc(w)}</div>`).join('')}
  </div>`).join('');
}

async function addFiles(fileList) {
  let added = 0;
  for (const file of fileList) {
    try {
      if (/\.3mf$/i.test(file.name)) {
        rawJobs.push({ name: file.name, kind: '3mf', entries: await unzipTextEntries(await file.arrayBuffer()) });
      } else {
        rawJobs.push({ name: file.name, kind: 'gcode', text: await file.text() });
      }
      added++;
    } catch (e) {
      $('status').textContent = `Could not read ${file.name}: ${e.message}`;
    }
  }
  if (added) { $('status').textContent = `${added} job(s) added.`; rebuild(); }
}

const drop = $('drop');
drop.onclick = () => $('fileInput').click();
$('fileInput').onchange = e => addFiles(e.target.files);
drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); addFiles(e.dataTransfer.files); };

$('loadSamples').onclick = async () => {
  const names = ['dragon-red-black.gcode', 'vase-blue-white.gcode', 'keychain-red-white-black.gcode', 'lamp-yellow-blue.gcode'];
  $('loaded0').value = 'PLA #FF2A2A'; $('loaded1').value = 'PLA #111111';
  $('spools').value = 'PLA #FF2A2A = 55';
  for (const n of names) {
    const text = await (await fetch('samples/' + n)).text();
    rawJobs.push({ name: n, kind: 'gcode', text });
  }
  $('status').textContent = 'Samples loaded — red spool set to 55 g, watch the runout warning.';
  rebuild();
};
$('clearJobs').onclick = () => { rawJobs.length = 0; $('status').textContent = ''; rebuild(); };
$('addPaste').onclick = () => {
  const text = $('pasteText').value.trim();
  if (!text) return;
  rawJobs.push({ name: $('pasteName').value || 'pasted-job.gcode', kind: 'gcode', text });
  rebuild();
};
for (const id of ['price', 'gap', 'start', 'loaded0', 'loaded1', 'loaded2', 'loaded3', 'spools']) {
  $(id).addEventListener('input', rebuild);
}

function download(name, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name; a.click();
  URL.revokeObjectURL(a.href);
}
$('exportMd').onclick = () => lastPlan && download('u1-queue-plan.md', queueReportMarkdown(lastPlan), 'text/markdown');
$('exportJson').onclick = () => lastPlan && download('u1-queue-plan.json', JSON.stringify(lastPlan, (k, v) => k === 'analysis' ? undefined : v, 2), 'application/json');
$('copyMd').onclick = async () => {
  if (!lastPlan) return;
  await navigator.clipboard.writeText(queueReportMarkdown(lastPlan));
  $('status').textContent = 'Plan copied to clipboard.';
};

rebuild();
