#!/usr/bin/env node
// Build audit/results/baseline.json (machine-readable baseline) from saved runs.
//   node audit/scripts/make-baseline.mjs --ladder <phase6 ladder dir> --phase5 <voice-*.json>
//        [--soak <soak-memory-10s.json>] [--fault unstable=<step json>] [--fault degraded=<step json>]
// The same file shape is read by compare-runs.mjs ({ global, steps }).
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const argv = process.argv.slice(2);
const get = (k) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : null);
const faults = argv.flatMap((a, i) => (a === '--fault' ? [argv[i + 1].split('=')] : []));
const read = (p) => JSON.parse(fs.readFileSync(path.resolve(ROOT, p), 'utf8'));

const ladderDir = get('ladder');
const csv = fs.readFileSync(path.resolve(ROOT, ladderDir, 'ladder.csv'), 'utf8').trim().split('\n');
const keys = csv[0].split(',');
const rows = csv.slice(1).map((l) => Object.fromEntries(l.split(',').map((v, i) => [keys[i], v === '' ? null : isNaN(+v) ? v : +v])));
const ladderSummary = read(path.join(ladderDir, 'ladder-summary.json'));
const p5 = read(get('phase5'));
const b = p5.baseline;

const global = {
  highestHealthyVus: ladderSummary.highestHealthy,
  firstUnhealthyVus: ladderSummary.verdicts.find((v) => !v.healthy)?.vus ?? null,
  stageFirstTokenP50: b.stages.firstTokenMs.p50,
  stageFirstTokenP95: b.stages.firstTokenMs.p95,
  stageFirstAudioP50: b.stages.firstAudioBrowserSttMs.p50,
  stageFirstAudioP95: b.stages.firstAudioBrowserSttMs.p95,
  stageSttP50: b.stages.sttTotalMs.p50,
  stageSttP95: b.stages.sttTotalMs.p95,
  appOverheadP50: b.overhead.appTotalMs.p50,
  appOverheadP95: b.overhead.appTotalMs.p95,
  rssAtRestMB: rows[0]?.rssMaxMB ?? null,
  rssAtHighestHealthyMB: rows.find((r) => r.vus === ladderSummary.highestHealthy)?.rssMaxMB ?? null,
};
for (const [name, file] of faults) {
  const f = read(file);
  global[`${name}UserVisibleErrorRate`] = f.summary.userVisibleErrorRate;
  global[`${name}TurnErrorRate`] = f.summary.errorRate;
  global[`${name}LlmAmplification`] = f.amplification.llm;
  global[`${name}TtsAmplification`] = f.amplification.tts;
}
if (get('soak')) {
  const s = read(get('soak'));
  global.soakRssStartMB = s.trend.rssStartMB;
  global.soakRssEndMB = s.trend.rssEndMB;
  global.soakHeapStartMB = s.trend.heapStartMB;
  global.soakHeapEndMB = s.trend.heapEndMB;
}

const out = {
  generatedAt: new Date().toISOString(),
  conditions: {
    gitSha: ladderSummary.meta.gitSha,
    machine: 'Apple M5 MacBook Air, 10 cores, 16 GB, macOS (Darwin 27.0.0), Node v24.18.0, ulimit -n 1048576',
    mockProfile: ladderSummary.meta.profile,
    seed: ladderSummary.meta.seed,
    workload: '80% browser-STT turns / 20% server-STT; real client SpeechChunker; TTS depth 2; listen to end; think log-normal median 5 s',
    serverConfig: 'defaults (TTS_CONCURRENCY=4, TTS_MAX_QUEUE=8), NODE_ENV=loadtest, production build',
    sources: { ladder: ladderDir, phase5: get('phase5'), soak: get('soak'), faults: Object.fromEntries(faults) },
  },
  global,
  steps: Object.fromEntries(rows.map((r) => [r.vus, r])),
};
const file = path.join(ROOT, 'audit/results/baseline.json');
fs.writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`wrote ${path.relative(ROOT, file)}`);
