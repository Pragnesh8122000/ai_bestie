#!/usr/bin/env node
// Generates the audit's SVG charts from saved result files (no dependencies).
//   node audit/scripts/charts.mjs --ladder A=<dir> [--ladder B=<dir>] [--soak <soak-memory-10s.json>]
// Each <dir> is an audit/results/phase6/<label>-<ts>/ folder containing ladder.csv.
// Colors: reference categorical slots 1-3 (validated light + dark), one y-axis per chart.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const OUT = path.join(ROOT, 'audit/charts');
fs.mkdirSync(OUT, { recursive: true });

const args = process.argv.slice(2);
const ladders = [];
let soakFile = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--ladder') {
    const [name, dir] = args[++i].split('=');
    ladders.push({ name, dir });
  } else if (args[i] === '--soak') soakFile = args[++i];
}

function readCsv(file) {
  const [head, ...lines] = fs.readFileSync(file, 'utf8').trim().split('\n');
  const keys = head.split(',');
  return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [keys[i], v === '' ? null : isNaN(+v) ? v : +v])));
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const nice = (max) => {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= max) return m * p;
  return 10 * p;
};

/**
 * Line chart. x is categorical (evenly spaced, e.g. VU steps) unless `numericX`.
 * series: [{ name, points: [[x, y]] }], at most 3 (categorical slots 1-3).
 */
function lineChart({ file, title, subtitle, xLabel, yLabel, series, numericX = false, xFormat = (x) => x, yFormat = (y) => y }) {
  const W = 760, H = 400, m = { t: 72, r: 130, b: 56, l: 64 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const xs = numericX ? null : [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort((a, b) => a - b);
  const allX = series.flatMap((s) => s.points.map((p) => p[0]));
  const xMin = Math.min(...allX), xMax = Math.max(...allX);
  const xPos = (x) => m.l + (numericX ? ((x - xMin) / (xMax - xMin || 1)) * pw : xs.length === 1 ? pw / 2 : (xs.indexOf(x) / (xs.length - 1)) * pw);
  const yMax = nice(Math.max(...series.flatMap((s) => s.points.map((p) => p[1] ?? 0))) * 1.05);
  const yPos = (y) => m.t + ph - (y / yMax) * ph;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax);
  const xTicks = numericX ? [0, 0.25, 0.5, 0.75, 1].map((f) => xMin + f * (xMax - xMin)) : xs;

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title><desc id="d">${esc(subtitle)}</desc>
<style>
  svg { --surface:#fcfcfb; --ink:#0b0b0b; --ink2:#52514e; --grid:#e4e3df; --s1:#2a78d6; --s2:#eb6834; --s3:#1baf7a; font-family: -apple-system, 'Segoe UI', Roboto, sans-serif; }
  @media (prefers-color-scheme: dark) { svg { --surface:#1a1a19; --ink:#f0efec; --ink2:#c3c2b7; --grid:#3a3a37; --s1:#3987e5; --s2:#d95926; --s3:#199e70; } }
  .bg{fill:var(--surface)} .t{fill:var(--ink);font-size:16px;font-weight:600} .st{fill:var(--ink2);font-size:12px}
  .ax{fill:var(--ink2);font-size:11px} .g{stroke:var(--grid);stroke-width:1} .base{stroke:var(--ink2);stroke-width:1}
  .lbl{fill:var(--ink);font-size:11px}
</style>
<rect class="bg" width="${W}" height="${H}" rx="8"/>
<text class="t" x="${m.l}" y="28">${esc(title)}</text>
<text class="st" x="${m.l}" y="48">${esc(subtitle)}</text>\n`;
  for (const t of ticks) {
    svg += `<line class="${t === 0 ? 'base' : 'g'}" x1="${m.l}" x2="${m.l + pw}" y1="${yPos(t)}" y2="${yPos(t)}"/>`;
    svg += `<text class="ax" x="${m.l - 8}" y="${yPos(t) + 4}" text-anchor="end">${esc(yFormat(Math.round(t * 10) / 10))}</text>\n`;
  }
  for (const x of xTicks) svg += `<text class="ax" x="${xPos(x)}" y="${m.t + ph + 18}" text-anchor="middle">${esc(xFormat(numericX ? Math.round(x) : x))}</text>`;
  svg += `<text class="ax" x="${m.l + pw / 2}" y="${H - 14}" text-anchor="middle">${esc(xLabel)}</text>`;
  svg += `<text class="ax" transform="translate(16 ${m.t + ph / 2}) rotate(-90)" text-anchor="middle">${esc(yLabel)}</text>\n`;

  series.slice(0, 3).forEach((s, i) => {
    const color = `var(--s${i + 1})`;
    const pts = s.points.filter((p) => p[1] !== null && p[1] !== undefined);
    if (!pts.length) return;
    svg += `<polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${pts.map((p) => `${xPos(p[0])},${yPos(p[1])}`).join(' ')}"/>\n`;
    if (pts.length <= 40) {
      for (const p of pts) {
        svg += `<circle cx="${xPos(p[0])}" cy="${yPos(p[1])}" r="4" fill="${color}" stroke="var(--surface)" stroke-width="2"><title>${esc(s.name)} — ${esc(xLabel)} ${esc(xFormat(p[0]))}: ${esc(yFormat(p[1]))}</title></circle>`;
      }
    }
    // Direct label at the line end (series count ≤ 3), plus legend below title.
    const last = pts[pts.length - 1];
    svg += `<text class="lbl" x="${xPos(last[0]) + 8}" y="${yPos(last[1]) + 4}">${esc(s.name)}</text>\n`;
  });
  if (series.length >= 2) {
    let lx = m.l;
    series.slice(0, 3).forEach((s, i) => {
      svg += `<rect x="${lx}" y="56" width="10" height="10" rx="2" fill="var(--s${i + 1})"/><text class="st" x="${lx + 14}" y="65">${esc(s.name)}</text>`;
      lx += 24 + s.name.length * 6.5;
    });
  }
  svg += '\n</svg>\n';
  fs.writeFileSync(path.join(OUT, file), svg);
  return file;
}

const written = [];
if (ladders.length) {
  const data = ladders.map((l) => ({ name: l.name, rows: readCsv(path.join(ROOT, l.dir, 'ladder.csv')) }));
  const s = (key) => data.map((d) => ({ name: d.name, points: d.rows.map((r) => [r.vus, r[key]]) }));
  const ms = (y) => `${(y / 1000).toFixed(1)} s`;
  written.push(lineChart({ file: 'e2e-first-audio-p95-vs-users.svg', title: 'Time to first audio (p95) vs concurrent users', subtitle: 'Turn start → first TTS audio received. Mock providers, calibrated normal profile.', xLabel: 'concurrent virtual users', yLabel: 'p95 latency', series: s('firstAudioP95'), yFormat: ms }));
  written.push(lineChart({ file: 'user-visible-errors-vs-users.svg', title: 'User-visible error rate vs concurrent users', subtitle: 'Share of voice turns that failed or had a TTS chunk skipped (missing sentences).', xLabel: 'concurrent virtual users', yLabel: '% of turns', series: s('userVisibleErrorRate'), yFormat: (y) => `${y}%` }));
  written.push(lineChart({ file: 'server-cpu-vs-users.svg', title: 'API process CPU (p95 of 1 s samples) vs users', subtitle: '100% = one core; Node runs the app on one thread.', xLabel: 'concurrent virtual users', yLabel: 'CPU % of one core', series: s('serverCpuP95'), yFormat: (y) => `${y}%` }));
  written.push(lineChart({ file: 'throughput-vs-users.svg', title: 'Voice turns per minute vs concurrent users', subtitle: 'Each user: speak → reply → listen → think (median 5 s) → repeat.', xLabel: 'concurrent virtual users', yLabel: 'turns / min', series: s('turnsPerMin') }));
  written.push(lineChart({ file: 'event-loop-lag-vs-users.svg', title: 'Event-loop delay (worst p99 per 1 s sample) vs users', subtitle: 'How long a ready callback waited for the single JS thread.', xLabel: 'concurrent virtual users', yLabel: 'ms', series: s('eventLoopP99Max'), yFormat: (y) => `${y} ms` }));
}
if (soakFile) {
  const soak = JSON.parse(fs.readFileSync(path.resolve(ROOT, soakFile), 'utf8'));
  const t0 = soak.samples10s[0].t;
  const pts = (k) => soak.samples10s.filter((x) => x[k] !== null && x[k] !== undefined).map((x) => [(x.t - t0) / 60000, x[k]]);
  written.push(lineChart({ file: 'soak-memory-over-time.svg', title: `Soak: API memory over ${Math.round((soak.samples10s.at(-1).t - t0) / 60000)} min`, subtitle: `${soak.meta.vus} virtual users, sampled every 10 s. A rising RSS/heap trend would indicate a leak.`, xLabel: 'minutes', yLabel: 'MB', numericX: true, series: [{ name: 'RSS', points: pts('rssMB') }, { name: 'JS heap used', points: pts('heapMB') }], yFormat: (y) => `${y} MB`, xFormat: (x) => `${x}` }));
}
console.log(written.map((f) => `audit/charts/${f}`).join('\n'));
