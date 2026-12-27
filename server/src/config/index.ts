import dotenv from 'dotenv';
import path from 'path';

// Load env from both the repo root and the server workspace so the key works
// whether you paste it into `/.env` or `/server/.env`. Dotenv keeps the first
// value it sees, so the documented root file is authoritative.
const rootDir = path.resolve(__dirname, '../../..');
// Load-test mode (server/src/loadtest/entry.ts) never reads the developer's
// .env files: they hold real provider keys, and dotenv would silently fill in
// any variable the load-test environment forgot to set.
if (process.env.LOAD_TEST !== '1') {
  dotenv.config({ path: path.resolve(rootDir, '.env') });
  dotenv.config({ path: path.resolve(rootDir, 'server/.env') });
}

// Provider base URLs: overridable so the load test can point the real HTTP
// code at local mocks. The defaults are the production endpoints.
const baseUrl = (value: string | undefined, fallback: string): string =>
  (value?.trim() || fallback).replace(/\/+$/, '');

const DEV_PLACEHOLDERS = new Set([
  'dev-secret-change-in-production',
  'http://localhost:5173',
  'mongodb://localhost:27017/ai-bestie',
]);

const isPlaceholder = (v: string | undefined): boolean =>
  !v || v.trim() === '' || DEV_PLACEHOLDERS.has(v);

const modelList = (value: string | undefined, defaults: string): string[] =>
  (value ?? defaults)
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);

// Containers the browser can decode. (Fish's raw 'pcm' has no header, so the
// client couldn't play it; it is deliberately not offered.)
export const FISH_FORMATS = ['mp3', 'wav', 'opus'] as const;
export type FishFormat = (typeof FISH_FORMATS)[number];
const fishFormat = (value: string | undefined): FishFormat => {
  const v = value?.trim().toLowerCase() ?? '';
  return (FISH_FORMATS as readonly string[]).includes(v) ? (v as FishFormat) : 'mp3';
};

// Fish accepts prosody.speed 0.5-2.0; out-of-range values are clamped.
const fishSpeed = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return value?.trim() && Number.isFinite(n) ? Math.min(2, Math.max(0.5, n)) : undefined;
};

const FISH_LATENCIES = ['low', 'balanced', 'normal'] as const;
const fishLatency = (value: string | undefined): (typeof FISH_LATENCIES)[number] | undefined => {
  const v = value?.trim().toLowerCase() ?? '';
  return (FISH_LATENCIES as readonly string[]).includes(v)
    ? (v as (typeof FISH_LATENCIES)[number])
    : undefined;
};

/**
 * Fail fast in production if required environment variables are missing or
 * still set to their insecure dev defaults. A missing JWT_SECRET here would
 * otherwise silently sign tokens with a publicly-known constant, allowing
 * anyone who reads the repo to forge a valid auth cookie.
 */
function validateProductionEnv(): void {
  if (config.nodeEnv !== 'production') return;

  if (process.env.LOAD_TEST === '1') {
    throw new Error('LOAD_TEST=1 (mock providers) must never run with NODE_ENV=production.');
  }

  const required: Array<[string, string | undefined]> = [
    ['JWT_SECRET', process.env.JWT_SECRET],
    ['CLIENT_URL', process.env.CLIENT_URL],
    ['MONGODB_URI', process.env.MONGODB_URI],
  ];

  const missing = required.filter(([, v]) => isPlaceholder(v));
  if (missing.length) {
    const names = missing.map(([n]) => n).join(', ');
    throw new Error(
      `Missing required environment variable(s) in production: ${names}. ` +
        'Set real values (not the dev defaults) before starting the server.',
    );
  }
}

export const config = {
  port: parseInt(process.env.PORT || '3001', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  mongodb: {
    uri: process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-bestie',
  },
  jwt: {
    secret: process.env.JWT_SECRET || 'dev-secret-change-in-production',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },
  google: {
    // Public OAuth 2.0 Web client ID shared with the SPA. An empty value keeps
    // Google sign-in safely disabled; email/password authentication still works.
    clientId: process.env.GOOGLE_CLIENT_ID?.trim() || '',
  },
  llm: {
    // Primary: Google Gemini (free tier) via its OpenAI-compatible endpoint.
    // Get a free key at https://aistudio.google.com/apikey
    // These stable identifiers are current as of 2026-09. Keep the order
    // configurable because free-tier capacity differs by account and region.
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiBaseUrl: baseUrl(
      process.env.GEMINI_BASE_URL,
      'https://generativelanguage.googleapis.com/v1beta/openai',
    ),
    // Text-chat models, lowest latency first. Measured 2026-11-24 on the free
    // tier (time to first token): Flash-Lite ~1s, gemini-3.8-flash 503s or
    // 10s+, gemini-3.5-flash 8-26s. The heavier model is only a last resort.
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    geminiFallbackModels: modelList(
      process.env.GEMINI_FALLBACK_MODELS,
      'gemini-flash-lite-latest,gemini-3.8-flash',
    ),
    // Voice turns use their own Gemini list: on the free tier Flash-Lite
    // usually answers in <1s where Flash often queues for 10s+ (measured
    // 2026-10). Text chat keeps the models above.
    geminiVoiceModels: modelList(
      process.env.GEMINI_VOICE_MODELS,
      'gemini-3.5-flash-lite,gemini-flash-lite-latest',
    ),
    // Voice turns hedge: if no token has arrived this long after starting a
    // model, the next one starts in parallel and the first to answer wins.
    voiceHedgeDelayMs: Math.max(250, Number(process.env.LLM_VOICE_HEDGE_MS) || 2000),
    // A voice attempt with no first token by then is dropped for the next
    // candidate (never the last one standing), so an all-hang turn ends in
    // seconds instead of the 30s stream timeout (audit F-007).
    voiceFirstTokenDeadlineMs: Math.max(1000, Number(process.env.LLM_VOICE_FIRST_TOKEN_MS) || 6000),

    // Secondary: OpenRouter (OpenAI-compatible) — used when Gemini is unavailable
    // (no key) or all its models are rate-limited. OpenRouter has no
    // catch-all free-router alias — each free model needs its own `:free`
    // id (verified against GET https://openrouter.ai/api/v1/models as of
    // 2026-09). Operators can override/extend via OPENROUTER_MODEL and
    // OPENROUTER_FALLBACK_MODELS as the free catalog changes.
    // Fastest first (probed 2026-11-24: nemotron-3-ultra ~0.9s). ernie-5.5 and
    // particle-1 left the free catalog by 2026-12-13 (404); the gemma and
    // nemotron-lightning ids below were present in GET /models that day.
    openrouterModel: process.env.OPENROUTER_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b:free',
    openrouterFallbackModels: modelList(
      process.env.OPENROUTER_FALLBACK_MODELS,
      'google/gemma-4-31b-it:free,google/gemma-4-26b-a4b-it:free,nvidia/nemotron-3.5-lightning:free',
    ),
    openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
    openrouterBaseUrl: baseUrl(process.env.OPENROUTER_BASE_URL, 'https://openrouter.ai/api/v1'),
  },
  // Voice-performance metrics (see utils/metricsLog.ts). Always one JSON line
  // per event on stdout; additionally appended to a daily JSONL file when a
  // directory is set. Defaults to server/logs outside production (hosted disks
  // are ephemeral, so production relies on the platform's stdout capture
  // unless VOICE_METRICS_DIR is set explicitly).
  metrics: {
    dir:
      process.env.VOICE_METRICS_DIR?.trim() ||
      (process.env.NODE_ENV === 'production' ? '' : path.resolve(rootDir, 'server/logs')),
  },
  client: {
    url: process.env.CLIENT_URL || 'http://localhost:5173',
  },
  // Voice replies (TTS) via the hosted Fish Audio API. If TTS is disabled or
  // FISH_API_KEY is missing, /api/tts returns 503 and the client falls back to
  // the browser speechSynthesis voice, so voice replies keep working.
  tts: {
    enabled: process.env.TTS_ENABLED !== 'false',
    fish: {
      // A pasted "Bearer <key>" (as in Fish's curl examples) still works.
      apiKey: (process.env.FISH_API_KEY ?? '').trim().replace(/^Bearer\s+/i, ''),
      model: process.env.FISH_TTS_MODEL?.trim() || 's2.1-pro-free',
      // The voice: a Fish Audio voice-model id (the 32-hex id in a voice's
      // fish.audio/m/<id> URL). FISH_REFERENCE_ID is the older name.
      voiceId:
        process.env.FISH_VOICE_ID?.trim() ||
        process.env.FISH_REFERENCE_ID?.trim() ||
        '711cf3ed00ab441a8f54a45058047b7a',
      // Optional; unset = Fish's defaults (speed 1, latency 'normal').
      speed: fishSpeed(process.env.FISH_TTS_SPEED),
      latency: fishLatency(process.env.FISH_TTS_LATENCY),
      format: fishFormat(process.env.FISH_TTS_FORMAT),
      baseUrl: (process.env.FISH_API_BASE_URL?.trim() || 'https://api.fish.audio').replace(
        /\/+$/,
        '',
      ),
    },
    maxChars: Number(process.env.TTS_MAX_CHARS ?? 1000),
    // Fish Audio requests in flight at once (a voice reply prefetches two
    // chunks per listener).
    concurrency: Math.max(1, Number(process.env.TTS_CONCURRENCY) || 4),
    // Requests allowed to wait for a slot before new ones get 503 + Retry-After.
    maxQueue: Math.max(1, Number(process.env.TTS_MAX_QUEUE) || 8),
    queueTimeoutMs: Math.max(1000, Number(process.env.TTS_QUEUE_TIMEOUT_MS) || 10_000),
    // Fairness across users (F-001): one user's reply holds at most this many
    // slots and waiting places, so a long reply cannot starve other listeners.
    perUserActive: Math.max(1, Number(process.env.TTS_PER_USER_ACTIVE) || 2),
    perUserQueue: Math.max(1, Number(process.env.TTS_PER_USER_QUEUE) || 4),
    // Answer 503 (and abort the upstream call) if one chunk takes longer than
    // this. The client gives up at 35s overall.
    inferenceTimeoutMs: Math.max(1000, Number(process.env.TTS_INFERENCE_TIMEOUT_MS) || 20_000),
    // Stream raw PCM to clients that ask for it (`stream: true`) so playback
    // starts on Fish Audio's first bytes, not after the whole chunk.
    // TTS_STREAM=false is the kill switch: every client gets the buffered
    // mp3 path again.
    stream: process.env.TTS_STREAM !== 'false',
  },
} as const;

export type Config = typeof config;

// Eagerly validate env on first import so a misconfigured production deploy
// crashes at boot instead of running with insecure defaults.
validateProductionEnv();
