// Mock latency/fault profiles. Medians in ms; p95 is the heavy tail.
// `normal` is CALIBRATED from real production-shaped timings in
// server/logs/voice-metrics-2026-10-0{1,2}.jsonl (14 voice turns on the
// current Flash-Lite voice models, 42 Fish Audio chunks):
//   LLM time-to-first-token p50 1.22s (max 1.57s); 3-4 token chunks ~45ms apart;
//   Fish TTS ≈ 400ms + 25ms/char (p50 1.68s at 49 chars, p90 3.06s).
// STT had no server-fallback samples, so it keeps the audit default (600ms).

const base = {
  stt: { median: 600, p95: 1500 },
  llm: { ttft: { median: 1200, p95: 1600 }, chunks: [3, 5], interval: [30, 60] },
  // TTS median scales with text length: perChar * chars + fixed.
  tts: { fixed: 400, perChar: 25, tail: 2.0 },
  faults: {},
  slowFraction: 0,
  slowFactor: 1,
};

export const PROFILES = {
  fast: {
    ...base,
    stt: { median: 250, p95: 625 },
    llm: { ttft: { median: 150, p95: 375 }, chunks: [5, 30], interval: [20, 40] },
    tts: { fixed: 100, perChar: 4, tail: 2.5 }, // ≈300ms at 50 chars
  },
  normal: base,
  slow: {
    ...base,
    stt: { median: 2000, p95: 5000 },
    llm: { ttft: { median: 2000, p95: 5000 }, chunks: [5, 30], interval: [80, 150] },
    tts: { fixed: 1000, perChar: 40, tail: 2.5 }, // ≈3s at 50 chars
  },
  // Faults are per-request probabilities, applied to every mocked service.
  unstable: { ...base, faults: { rate429: 0.02, rate500: 0.01, hang: 0.01 } },
  degraded: {
    ...base,
    slowFraction: 0.1,
    slowFactor: 5,
    faults: {
      rate429: 0.01,
      rate500: 0.01,
      hang: 0.01,
      truncated: 0.01,
      malformed: 0.005,
      empty: 0.005,
    },
  },
};

// Seeded PRNG (mulberry32) + log-normal sampling, so a run is reproducible.
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => {
    const u = Math.max(next(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
  };
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    // median m, 95th percentile q  →  sigma = ln(q/m) / 1.645
    lognormal: (m, q) => m * Math.exp((Math.log(q / m) / 1.645) * normal()),
  };
}
