// Virtual-user load runner: auth (local JWT) → open conversation → voice turns
// with log-normal think time, sampled resources, summarized per-stage results.
import {
  gitSha,
  mockProfile,
  mockReset,
  mockStats,
  newUser,
  openConversation,
  rng,
  serverStats,
  sleep,
  startSampler,
  summary,
  voiceTurn,
  type Sample,
  type TurnResult,
} from './lib';

export interface LoadOptions {
  label: string;
  vus: number;
  rampSec: number;
  holdSec: number;
  sttFraction?: number; // share of turns using server STT (removed from the app; keep 0)
  thinkMedianMs?: number; // default 5000, p95 15000
  profile?: string;
  seed?: number;
  userOffset?: number;
  /** Optional per-second VU target (spike shapes); overrides vus/ramp. */
  shape?: (elapsedSec: number) => number;
  totalSec?: number;
}

export async function runLoad(o: LoadOptions) {
  const seed = o.seed ?? 42;
  const profile = o.profile ?? 'normal';
  await mockProfile(profile, seed);
  await mockReset();
  const before = await serverStats();
  const rand = rng(seed);
  const turns: TurnResult[] = [];
  const setupErrors: string[] = [];
  let active = 0;
  const sampler = startSampler(1000, () => active);
  const t0 = performance.now();
  const totalMs = (o.totalSec ?? o.rampSec + o.holdSec) * 1000;
  const deadline = t0 + totalMs;

  const vu = async (i: number, startDelayMs: number, until: () => boolean) => {
    await sleep(startDelayMs);
    if (performance.now() >= deadline || !until()) return;
    const u = newUser((o.userOffset ?? 0) + i);
    try {
      await openConversation(u);
    } catch (e) {
      setupErrors.push((e as Error).message);
      return;
    }
    active++;
    try {
      while (performance.now() < deadline && until()) {
        const r = await voiceTurn(u, { serverStt: rand.next() < (o.sttFraction ?? 0) });
        turns.push(r);
        // The user hears the reply to the end before speaking again.
        const listening = (r.playbackEndMs ?? 0) - (r.totalMs ?? 0);
        if (listening > 0)
          await sleep(Math.min(listening, Math.max(0, deadline - performance.now())));
        const think = rand.lognormal(o.thinkMedianMs ?? 5000, (o.thinkMedianMs ?? 5000) * 3);
        await sleep(Math.min(think, Math.max(0, deadline - performance.now())));
      }
    } finally {
      active--;
    }
  };

  const tasks: Promise<void>[] = [];
  if (o.shape) {
    // Spike/burst: VU i runs while the target at the current second exceeds i.
    const maxVus = Math.max(...Array.from({ length: o.totalSec! }, (_, s) => o.shape!(s)));
    for (let i = 0; i < maxVus; i++) {
      tasks.push(
        (async () => {
          while (performance.now() < deadline) {
            const sec = (performance.now() - t0) / 1000;
            if (o.shape!(sec) > i) {
              await vu(i, 0, () => o.shape!((performance.now() - t0) / 1000) > i);
            } else await sleep(250);
          }
        })(),
      );
    }
  } else {
    for (let i = 0; i < o.vus; i++) {
      tasks.push(vu(i, (o.rampSec * 1000 * i) / Math.max(1, o.vus), () => true));
    }
  }
  await Promise.all(tasks);
  sampler.stop();
  await sleep(1500); // let in-flight mock requests settle before reading counters
  const after = await serverStats();
  const mock = await mockStats();
  return {
    meta: meta(o, profile, seed, t0),
    turns,
    samples: sampler.samples,
    setupErrors,
    before,
    after,
    mock,
  };
}

function meta(o: LoadOptions, profile: string, seed: number, t0: number) {
  return {
    label: o.label,
    gitSha: gitSha(),
    command: process.argv.join(' '),
    mockProfile: profile,
    seed,
    vus: o.vus,
    rampSec: o.rampSec,
    holdSec: o.holdSec,
    sttFraction: o.sttFraction ?? 0,
    thinkMedianMs: o.thinkMedianMs ?? 5000,
    startedAt: new Date(Date.now() - (performance.now() - t0)).toISOString(),
    durationSec: Math.round((performance.now() - t0) / 1000),
  };
}

export function summarize(run: Awaited<ReturnType<typeof runLoad>>) {
  const { turns, samples, mock, after } = run;
  const ok = turns.filter((t) => t.ok);
  const s = (k: keyof TurnResult) => summary(ok.map((t) => t[k] as number | undefined));
  const ttsTotals = turns.reduce<Record<string, number>>((acc, t) => {
    for (const [k, v] of Object.entries(t.ttsStatus)) acc[k] = (acc[k] || 0) + v;
    return acc;
  }, {});
  const ttsRequests = Object.values(ttsTotals).reduce((a, b) => a + b, 0);
  const errors = turns
    .filter((t) => !t.ok)
    .reduce<Record<string, number>>((acc, t) => {
      acc[t.error || 'unknown'] = (acc[t.error || 'unknown'] || 0) + 1;
      return acc;
    }, {});
  const field = (pick: (x: Sample) => number | undefined) => summary(samples.map(pick));
  const c = mock.counters;
  const llmRequests = c.gemini.requests + c.openrouter.requests;
  const durationSec = run.meta.durationSec || 1;
  // A reply with a skipped TTS chunk is a user-visible failure too (missing sentences).
  const skipped = (t: TurnResult) => t.ttsChunks - (t.ttsStatus['200'] ?? 0);
  const degraded = turns.filter((t) => !t.ok || skipped(t) > 0).length;
  const chunks = turns.reduce((n, t) => n + t.ttsChunks, 0);
  const skippedChunks = turns.reduce((n, t) => n + skipped(t), 0);
  const httpTotal = (x: any) =>
    x ? Object.values(x.totalRequests as Record<string, number>).reduce((a, b) => a + b, 0) : 0;
  return {
    turns: turns.length,
    okTurns: ok.length,
    userVisibleErrorRate: turns.length ? Math.round((degraded / turns.length) * 10000) / 100 : 0,
    ttsChunks: chunks,
    ttsSkippedChunks: skippedChunks,
    ttsSkipRate: chunks ? Math.round((skippedChunks / chunks) * 10000) / 100 : 0,
    httpRps: Math.round(((httpTotal(after) - httpTotal(run.before)) / durationSec) * 10) / 10,
    errorRate: turns.length
      ? Math.round(((turns.length - ok.length) / turns.length) * 10000) / 100
      : 0,
    errors,
    turnsPerMin: Math.round((turns.length / durationSec) * 60 * 10) / 10,
    crossSessionLeaks: turns.reduce((n, t) => n + t.crossNonce.length, 0),
    sseOrderViolations: turns.filter((t) => !t.sseOrderOk).length,
    stages: {
      sttMs: summary(ok.filter((t) => t.serverStt).map((t) => t.sttMs)),
      chatHeadersMs: s('headersMs'),
      firstTokenMs: s('firstTokenMs'),
      streamDoneMs: s('doneMs'),
      ttsFirstRequestMs: s('ttsFirstMs'),
      firstAudioMs: s('firstAudioMs'),
      playbackEndMs: s('playbackEndMs'),
    },
    tts: {
      requests: ttsRequests,
      byStatus: ttsTotals,
      retries: turns.reduce((n, t) => n + t.ttsRetries, 0),
    },
    mock: {
      llmRequests,
      llmPerTurn: turns.length ? Math.round((llmRequests / turns.length) * 100) / 100 : null,
      sttRequests: c.openai.requests,
      ttsRequests: c.fish.requests,
      cancellations: {
        llm: c.gemini.cancelled + c.openrouter.cancelled,
        stt: c.openai.cancelled,
        tts: c.fish.cancelled,
      },
      maxInflight: {
        gemini: c.gemini.maxInflight,
        fish: c.fish.maxInflight,
        openai: c.openai.maxInflight,
      },
      faults: {
        gemini: c.gemini.faults,
        openrouter: c.openrouter.faults,
        openai: c.openai.faults,
        fish: c.fish.faults,
      },
      hangUnreleased: SERVICES.reduce((n, k) => n + c[k].hangUnreleased, 0),
      authRejected: c.authRejected,
      nonMockKeySeen: c.nonMockKeySeen,
      cpuPercentLifetime: mock.cpuPercentLifetime,
    },
    resources: {
      serverCpuPercent: field((x) => x.server?.cpuPercent),
      rssMB: field((x) => (x.server ? x.server.memory.rss / 1048576 : undefined)),
      heapUsedMB: field((x) => (x.server ? x.server.memory.heapUsed / 1048576 : undefined)),
      eventLoopP99Ms: field((x) => x.server?.eventLoopDelayMs.p99),
      eventLoopMaxMs: field((x) => x.server?.eventLoopDelayMs.max),
      handles: field((x) => x.server?.handles.total),
      tcpHandles: field((x) => x.server?.handles.tcp),
      activeChatStreams: field((x) => x.server?.activeRequests.chatStream),
      activeTts: field((x) => x.server?.activeRequests.tts),
      mongoInUse: field((x) => x.server?.mongoPool.inUse),
      hostCpuPercent: field((x) => x.hostCpuPercent),
      generatorCpuPercent: field((x) => x.generatorCpuPercent),
      mockCpuPercent: field((x) => x.mock?.cpu),
    },
    blockedOutbound: after.blockedOutbound,
  };
}

const SERVICES = ['gemini', 'openrouter', 'openai', 'fish'] as const;
