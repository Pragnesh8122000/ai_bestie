// Phase 6: load / stress / spike / burst / soak / recovery (mock providers only).
//   npx tsx tests/load/harness/load.ts --mode ladder [--label A] [--steps 1,5,10,25,50,100] [--hold 150] [--force]
//   npx tsx tests/load/harness/load.ts --mode step --vus 10 --profile unstable [--hold 150]
//   npx tsx tests/load/harness/load.ts --mode spike --low 10 --high 100
//   npx tsx tests/load/harness/load.ts --mode burst --vus 25
//   npx tsx tests/load/harness/load.ts --mode soak --vus 6 --minutes 30
//   npx tsx tests/load/harness/load.ts --mode recovery --minutes 5
// 100 concurrent virtual users is the hard ceiling for this audit.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, gitSha, providerTimings, save, serverStats, sleep, stamp, startSampler, summary } from './lib';
import { runLoad, summarize } from './runner';

const CEILING = 100;
const argv = process.argv;
const arg = (n: string, d?: string) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const num = (n: string, d: number) => Number(arg(n, String(d)));
const mode = arg('mode', 'step')!;
const profile = arg('profile', 'normal')!;
const seed = num('seed', 42);
const label = arg('label', mode)!;
const runDir = `phase6/${label}-${stamp()}`;

async function step(vus: number, o: { rampSec?: number; holdSec?: number; profile?: string; name?: string } = {}) {
  if (vus > CEILING) throw new Error(`refusing ${vus} VUs: ceiling is ${CEILING}`);
  const since = Date.now();
  const run = await runLoad({ label: `${label}-${vus}vu`, vus, rampSec: o.rampSec ?? 30, holdSec: o.holdSec ?? num('hold', 150), profile: o.profile ?? profile, seed, userOffset: vus * 10_000 + Math.floor(Math.random() * 1e6) });
  const sum = summarize(run);
  const timings = await providerTimings(run.turns, since);
  const overhead = {
    appTotalMs: summary(timings.map((t) => t.appOverheadMs)),
    llmMs: summary(timings.map((t) => t.llmOverheadMs)),
    ttsMs: summary(timings.map((t) => t.ttsOverheadMs)),
    sttMs: summary(timings.filter((t) => t.serverStt).map((t) => t.sttOverheadMs)),
    provider: {
      sttMs: summary(timings.filter((t) => t.serverStt).map((t) => t.sttProviderMs)),
      llmTtftMs: summary(timings.map((t) => t.llmTtftProviderMs)),
      ttsMs: summary(timings.map((t) => t.ttsProviderMs)),
    },
  };
  const amplification = {
    llm: sum.mock.llmPerTurn,
    stt: run.turns.filter((t) => t.serverStt).length ? Math.round((sum.mock.sttRequests / run.turns.filter((t) => t.serverStt).length) * 100) / 100 : null,
    tts: sum.ttsChunks ? Math.round((sum.mock.ttsRequests / sum.ttsChunks) * 100) / 100 : null,
  };
  const file = save(runDir, o.name ?? `step-${String(vus).padStart(3, '0')}vu-${o.profile ?? profile}`, { meta: run.meta, summary: sum, overhead, amplification, setupErrors: run.setupErrors, turns: run.turns, timings, samples: run.samples });
  return { vus, file, sum, overhead, amplification, meta: run.meta };
}

type StepOut = Awaited<ReturnType<typeof step>>;
function row(s: StepOut) {
  const r = s.sum.resources;
  return {
    vus: s.vus,
    profile: s.meta.mockProfile,
    turns: s.sum.turns,
    turnsPerMin: s.sum.turnsPerMin,
    httpRps: s.sum.httpRps,
    firstAudioP50: s.sum.stages.firstAudioMs.p50,
    firstAudioP95: s.sum.stages.firstAudioMs.p95,
    firstAudioP99: s.sum.stages.firstAudioMs.p99,
    firstTokenP95: s.sum.stages.firstTokenMs.p95,
    sttP95: s.sum.stages.sttMs.p95,
    ttsFirstReqP95: s.sum.stages.ttsFirstRequestMs.p95,
    appOverheadP95: s.overhead.appTotalMs.p95,
    turnErrorRate: s.sum.errorRate,
    userVisibleErrorRate: s.sum.userVisibleErrorRate,
    ttsSkipRate: s.sum.ttsSkipRate,
    llmAmplification: s.amplification.llm,
    ttsAmplification: s.amplification.tts,
    serverCpuP95: r.serverCpuPercent.p95,
    rssMaxMB: r.rssMB.max,
    eventLoopP99Max: r.eventLoopP99Ms.max,
    activeStreamsMax: r.activeChatStreams.max,
    activeTtsMax: r.activeTts.max,
    mongoInUseMax: r.mongoInUse.max,
    hostCpuP95: r.hostCpuPercent.p95,
    generatorCpuP95: r.generatorCpuPercent.p95,
    mockCpuP95: r.mockCpuPercent.p95,
    blockedOutbound: s.sum.blockedOutbound,
    file: s.file,
  };
}

function health(s: StepOut, baseP95: number | null) {
  const r = row(s);
  const reasons: string[] = [];
  if (r.blockedOutbound !== 0) reasons.push('OUTBOUND CALL ATTEMPTED — results invalid');
  if (baseP95 && r.firstAudioP95 !== null && r.firstAudioP95 >= 2 * baseP95) reasons.push(`firstAudio p95 ${r.firstAudioP95} ≥ 2× baseline ${baseP95}`);
  if (r.userVisibleErrorRate >= 1) reasons.push(`user-visible error rate ${r.userVisibleErrorRate}% ≥ 1%`);
  if ((r.generatorCpuP95 ?? 0) > 70) reasons.push(`generator CPU p95 ${r.generatorCpuP95}% > 70% (measures the laptop)`);
  if ((r.mockCpuP95 ?? 0) > 70) reasons.push(`mock CPU p95 ${r.mockCpuP95}% > 70% (measures the laptop)`);
  if ((r.hostCpuP95 ?? 0) > 85) reasons.push(`host CPU p95 ${r.hostCpuP95}% > 85% (measures the laptop)`);
  const laptopBound = reasons.some((x) => x.includes('laptop'));
  return { healthy: reasons.length === 0, reasons, laptopBound };
}

function writeCsv(rows: ReturnType<typeof row>[], name: string) {
  if (!rows.length) return;
  const keys = Object.keys(rows[0]);
  const csv = [keys.join(','), ...rows.map((r) => keys.map((k) => (r as any)[k] ?? '').join(','))].join('\n');
  const file = path.join(ROOT, 'audit/results', runDir, `${name}.csv`);
  fs.writeFileSync(file, csv + '\n');
  return path.relative(ROOT, file);
}

async function ladder() {
  const steps = (arg('steps', '1,5,10,25,50,100') as string).split(',').map(Number);
  const forceAll = argv.includes('--force');
  const rows = [];
  const verdicts = [];
  let baseP95: number | null = null;
  for (const vus of steps) {
    console.log(`[${new Date().toISOString()}] step ${vus} VUs (${profile})…`);
    const s = await step(vus);
    if (baseP95 === null) baseP95 = s.sum.stages.firstAudioMs.p95;
    const h = health(s, vus === steps[0] ? null : baseP95);
    rows.push(row(s));
    verdicts.push({ vus, ...h });
    console.log(JSON.stringify({ ...row(s), ...h }));
    writeCsv(rows, 'ladder');
    if (!h.healthy && (!forceAll || h.laptopBound)) {
      console.log(`stopping ladder at ${vus}: ${h.reasons.join('; ')}`);
      break;
    }
    await sleep(15_000);
  }
  const healthy = verdicts.filter((v) => v.healthy).map((v) => v.vus);
  save(runDir, 'ladder-summary', { meta: { label, profile, seed, gitSha: gitSha(), command: argv.join(' '), forceAll }, baselineFirstAudioP95: baseP95, verdicts, highestHealthy: healthy.length ? Math.max(...healthy) : null, rows });
  console.log(`highest healthy: ${healthy.length ? Math.max(...healthy) : 'none'}; results in audit/results/${runDir}`);
}

async function spike() {
  const low = num('low', 10);
  const high = num('high', 100);
  const seg = num('segment', 60);
  const since = Date.now();
  const run = await runLoad({ label: `${label}-spike`, vus: high, rampSec: 0, holdSec: 0, totalSec: seg * 3, profile, seed, userOffset: 7e6 + Math.floor(Math.random() * 1e6), shape: (sec) => (sec < seg ? low : sec < 2 * seg ? high : low) });
  const sum = summarize(run);
  // Per-segment view: latency/errors before, during and after the spike.
  const t0 = new Date(run.meta.startedAt).getTime();
  const seg3 = [0, 1, 2].map((i) => {
    const ts = run.turns.filter((t) => t.startedAt >= t0 + i * seg * 1000 && t.startedAt < t0 + (i + 1) * seg * 1000);
    const skipped = ts.filter((t) => !t.ok || t.ttsChunks > (t.ttsStatus['200'] ?? 0)).length;
    return { segment: ['before', 'spike', 'after'][i], vus: [low, high, low][i], turns: ts.length, firstAudio: summary(ts.filter((t) => t.ok).map((t) => t.firstAudioMs)), userVisibleErrorRate: ts.length ? Math.round((skipped / ts.length) * 10000) / 100 : 0 };
  });
  const timings = await providerTimings(run.turns, since);
  console.log(JSON.stringify(seg3, null, 1));
  console.log(save(runDir, 'spike', { meta: { ...run.meta, low, high, segmentSec: seg }, segments: seg3, summary: sum, turns: run.turns, timings, samples: run.samples }));
}

async function soak() {
  const vus = num('vus', 6);
  const minutes = num('minutes', 30);
  const s = await step(vus, { rampSec: 30, holdSec: minutes * 60 - 30, name: `soak-${vus}vu-${minutes}min` });
  // Memory trend: RSS/heap sampled every 10 s.
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, s.file), 'utf8'));
  const tenS = data.samples.filter((_: any, i: number) => i % 10 === 0).map((x: any) => ({ t: x.t, rssMB: x.server && Math.round(x.server.memory.rss / 1048576), heapMB: x.server && Math.round(x.server.memory.heapUsed / 1048576), handles: x.server?.handles.total }));
  const first = tenS.slice(6, 12);
  const last = tenS.slice(-6);
  const avg = (a: any[], k: string) => Math.round(a.reduce((n, x) => n + (x[k] ?? 0), 0) / Math.max(1, a.length));
  const trend = { rssStartMB: avg(first, 'rssMB'), rssEndMB: avg(last, 'rssMB'), heapStartMB: avg(first, 'heapMB'), heapEndMB: avg(last, 'heapMB'), handlesStart: avg(first, 'handles'), handlesEnd: avg(last, 'handles') };
  console.log(JSON.stringify({ ...row(s), trend }));
  save(runDir, `soak-memory-10s`, { meta: s.meta, trend, samples10s: tenS });
}

async function recovery() {
  const minutes = num('minutes', 5);
  const before = await serverStats();
  const sampler = startSampler(10_000);
  await sleep(minutes * 60_000);
  sampler.stop();
  const after = await serverStats();
  const pick = (x: any) => ({ rssMB: Math.round(x.memory.rss / 1048576), heapMB: Math.round(x.memory.heapUsed / 1048576), handles: x.handles, active: x.activeRequests, mongoInUse: x.mongoPool.inUse });
  const out = { meta: { mode: 'recovery', minutes, gitSha: gitSha(), command: argv.join(' ') }, start: pick(before), end: pick(after), samples: sampler.samples.map((s) => s.server && { t: s.t, ...pick(s.server) }) };
  console.log(JSON.stringify({ start: out.start, end: out.end }));
  save(runDir, 'recovery', out);
}

async function main() {
  console.log(`mode=${mode} profile=${profile} seed=${seed} → audit/results/${runDir}`);
  if (mode === 'ladder') await ladder();
  else if (mode === 'spike') await spike();
  else if (mode === 'soak') await soak();
  else if (mode === 'recovery') await recovery();
  else if (mode === 'burst') {
    const s = await step(num('vus', 25), { rampSec: 1, holdSec: num('hold', 60), name: `burst-${num('vus', 25)}vu` });
    console.log(JSON.stringify(row(s)));
  } else {
    const s = await step(num('vus', 10));
    console.log(JSON.stringify({ ...row(s), amplification: s.amplification, faults: s.sum.mock.faults, errors: s.sum.errors }));
    writeCsv([row(s)], 'step');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
