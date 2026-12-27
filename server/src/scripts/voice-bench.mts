/**
 * Voice latency benchmark against the REAL providers (Gemini/OpenRouter + Fish
 * Audio), in-process, no database or browser needed.
 *
 * One turn = "the transcript reached the server" → the first reply audio is
 * playable, through the production code paths: `streamChat` (voice mode,
 * hedged), the client's own `SpeechChunker`, and `synthesize` (buffered mp3)
 * or `synthesizeStream` (PCM as it arrives). Turns alternate between the two
 * TTS paths so provider drift hits both equally.
 *
 *   npm run voice-bench -w server                    # 24 turns, gate on the stream path
 *   npm run voice-bench -w server -- --turns 40
 *   npm run voice-bench -w server -- --modes stream  # one path only
 *   npm run voice-bench -w server -- --modes stream --rate 30 --turns 30
 *                                  # load: 30 turns/minute, overlapping (provider quota cliff)
 *
 * Not measured here (they happen in the browser / network, see voice-report):
 * end-of-speech detection, client↔server network, audio output latency.
 *
 * Exits 1 when the gated path misses its budget (BENCH_P50_MS / BENCH_P95_MS,
 * default 1300 / 2200 ms transcript → first audio). Writes JSON to
 * audit/results/voice-bench/. Logs timings only, never text.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Types } from 'mongoose';

process.env.NODE_ENV ??= 'development';
// Keep the service's own JSONL metric lines out of the developer's logs dir.
process.env.VOICE_METRICS_DIR ??= fs.mkdtempSync('/tmp/voice-bench-');

const { streamChat } = await import('../services/llmService.js');
const { synthesize, synthesizeStream } = await import('../services/ttsService.js');
const { VOICE_MODE_MAX_TOKENS } = await import('../services/chatService.js');
const { Persona } = await import('../models/Persona.js');
const { SpeechChunker } = await import('../../../client/src/utils/speechChunker.ts');
const { STREAM_PREBUFFER_MS } = await import('../../../client/src/utils/pcmStream.ts');

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const TURNS = Number(opt('turns', '24'));
const MODES = opt('modes', 'buffered,stream').split(',') as Mode[];
// Turns started per minute regardless of completion (0 = one after another).
const RATE = Number(opt('rate', '0'));
const GATE: Mode = MODES.includes('stream') ? 'stream' : MODES[0];
const P50_BUDGET = Number(process.env.BENCH_P50_MS || 1300);
const P95_BUDGET = Number(process.env.BENCH_P95_MS || 2200);
const PCM_BYTES_PER_MS = 48; // 24 kHz, 16-bit mono

type Mode = 'buffered' | 'stream';

const persona = new Persona({
  userId: new Types.ObjectId(),
  name: 'Sam',
  archetype: 'friend',
});
const systemPrompt = persona.getSystemPrompt(true);

// Casual, spoken-style openers like real voice turns.
const UTTERANCES = [
  'ugh today was so long, work was brutal',
  'hey, guess what, I finally finished that project',
  "I can't sleep and my mind won't stop racing",
  'what should I cook tonight, I have rice and eggs',
  'my friend cancelled on me again and I feel kind of hurt',
  'do you think I should learn guitar or piano',
  "I've been feeling really unmotivated lately",
  'tell me something that will make me smile',
  'I have an interview tomorrow and I am nervous',
  'it is raining here and I kind of love it',
  'I keep procrastinating on my workout, help',
  'what is a good way to calm down when I am anxious',
];

interface Turn {
  mode: Mode;
  ok: boolean;
  error?: string;
  provider?: string;
  model?: string;
  llmFirstTokenMs?: number;
  firstChunkMs?: number;
  firstChunkChars?: number;
  ttsFirstByteMs?: number;
  ttsDoneMs?: number;
  /** transcript → first audio playable by the client. */
  firstAudioMs?: number;
  /** stream only: milliseconds of silence mid-chunk for each candidate prebuffer. */
  underrunMs?: Record<string, number>;
}

async function runTurn(i: number, mode: Mode): Promise<Turn> {
  const t0 = performance.now();
  const since = () => Math.round(performance.now() - t0);
  const chunker = new SpeechChunker();
  const turn: Turn = { mode, ok: false };
  let firstChunk: string | null = null;
  let resolveChunk!: (c: string | null) => void;
  const chunkReady = new Promise<string | null>((r) => (resolveChunk = r));

  const llm = streamChat({
    systemPrompt,
    messages: [{ role: 'user', content: UTTERANCES[i % UTTERANCES.length] }],
    maxTokens: VOICE_MODE_MAX_TOKENS,
    latencyMode: true,
    onProvider: (p) => {
      turn.provider = p.provider;
      turn.model = p.model;
    },
    onToken: (token) => {
      turn.llmFirstTokenMs ??= since();
      if (firstChunk) return;
      const [c] = chunker.push(token);
      if (c) {
        firstChunk = c;
        resolveChunk(c);
      }
    },
  }).then(
    () => {
      if (!firstChunk) resolveChunk(chunker.flush()[0] ?? null);
    },
    (e: Error) => {
      turn.error = e.name;
      resolveChunk(null);
    },
  );

  const chunk = await chunkReady;
  if (!chunk) {
    await llm;
    return turn;
  }
  turn.firstChunkMs = since();
  turn.firstChunkChars = chunk.length;
  const ttsStart = performance.now();
  const ac = new AbortController();
  try {
    if (mode === 'buffered') {
      await synthesize(chunk, ac.signal);
      turn.ttsDoneMs = Math.round(performance.now() - ttsStart);
      turn.ttsFirstByteMs = turn.ttsDoneMs;
      turn.firstAudioMs = since();
    } else {
      const arrivals: Array<[number, number]> = []; // [ms since first byte, audio ms received]
      let first = 0;
      let bytes = 0;
      await synthesizeStream(chunk, ac.signal, {
        start: () => {},
        write: (c) => {
          const now = performance.now();
          if (!first) first = now;
          bytes += c.length;
          arrivals.push([now - first, bytes / PCM_BYTES_PER_MS]);
        },
      });
      turn.ttsFirstByteMs = Math.round(first - ttsStart);
      turn.ttsDoneMs = Math.round(performance.now() - ttsStart);
      // The client starts once STREAM_PREBUFFER_MS of audio is in (or the stream ends).
      const startAfter = (prebuf: number) =>
        (arrivals.find(([, a]) => a >= prebuf) ?? arrivals.at(-1)!)[0];
      turn.firstAudioMs = Math.round(first - t0 + startAfter(STREAM_PREBUFFER_MS));
      turn.underrunMs = {};
      for (const prebuf of [0, 100, 200, STREAM_PREBUFFER_MS, 400, 600]) {
        // Simulated playback from `start`: whenever audio arrives after what
        // was already received has run out, that wait is audible silence.
        const start = startAfter(prebuf);
        let received = 0;
        let gap = 0;
        let endAt = start;
        for (const [t, a] of arrivals) {
          if (t <= start) {
            received = a;
            endAt = start + received;
            continue;
          }
          if (t > endAt) {
            gap += t - endAt;
            endAt = t;
          }
          endAt += a - received;
          received = a;
        }
        turn.underrunMs[String(prebuf)] = Math.round(gap);
      }
    }
    turn.ok = true;
  } catch (e) {
    turn.error = (e as Error).name;
  }
  await llm;
  return turn;
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const stat = (turns: Turn[], key: keyof Turn) => {
  const xs = turns.map((t) => t[key]).filter((v): v is number => typeof v === 'number');
  return { p50: pct(xs, 50), p95: pct(xs, 95), n: xs.length };
};

const turns: Turn[] = [];
const logTurn = (i: number, mode: Mode, t: Turn) =>
  console.log(
    `#${String(i + 1).padStart(2)} ${mode.padEnd(8)} ${t.ok ? 'ok ' : 'ERR'} ttft=${t.llmFirstTokenMs ?? '-'} chunk=${t.firstChunkMs ?? '-'}(${t.firstChunkChars ?? '-'}c) tts1st=${t.ttsFirstByteMs ?? '-'} ttsDone=${t.ttsDoneMs ?? '-'} FIRST_AUDIO=${t.firstAudioMs ?? '-'} ${t.model ?? ''} ${t.error ?? ''}`,
  );
if (RATE > 0) {
  // Load mode: start a turn every 60/RATE seconds whether or not earlier
  // ones finished, like several users talking at once.
  const running: Promise<void>[] = [];
  for (let i = 0; i < TURNS; i++) {
    const mode = MODES[i % MODES.length];
    running.push(
      runTurn(i, mode).then((t) => {
        turns.push(t);
        logTurn(i, mode, t);
      }),
    );
    if (i < TURNS - 1) await new Promise((r) => setTimeout(r, 60_000 / RATE));
  }
  await Promise.all(running);
} else {
  for (let i = 0; i < TURNS; i++) {
    const mode = MODES[i % MODES.length];
    const t = await runTurn(i, mode);
    turns.push(t);
    logTurn(i, mode, t);
    await new Promise((r) => setTimeout(r, 400)); // spare free-tier rate limits
  }
}

const summary: Record<string, unknown> = {};
for (const mode of MODES) {
  const ts = turns.filter((t) => t.mode === mode);
  const ok = ts.filter((t) => t.ok);
  summary[mode] = {
    turns: ts.length,
    failed: ts.length - ok.length,
    llmFirstTokenMs: stat(ok, 'llmFirstTokenMs'),
    firstChunkMs: stat(ok, 'firstChunkMs'),
    firstChunkChars: stat(ok, 'firstChunkChars'),
    ttsFirstByteMs: stat(ok, 'ttsFirstByteMs'),
    ttsDoneMs: stat(ok, 'ttsDoneMs'),
    firstAudioMs: stat(ok, 'firstAudioMs'),
    ...(mode === 'stream'
      ? {
          underrunTotalMsByPrebuffer: Object.fromEntries(
            Object.keys(ok[0]?.underrunMs ?? {}).map((k) => [
              k,
              ok.reduce((sum, t) => sum + (t.underrunMs?.[k] ?? 0), 0),
            ]),
          ),
          turnsWithUnderrunByPrebuffer: Object.fromEntries(
            Object.keys(ok[0]?.underrunMs ?? {}).map((k) => [
              k,
              ok.filter((t) => (t.underrunMs?.[k] ?? 0) > 20).length,
            ]),
          ),
        }
      : {}),
  };
}

const gated = summary[GATE] as { firstAudioMs: { p50: number; p95: number }; failed: number };
const pass =
  gated.firstAudioMs.p50 <= P50_BUDGET && gated.firstAudioMs.p95 <= P95_BUDGET && gated.failed === 0;

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '../../../audit/results/voice-bench');
fs.mkdirSync(outDir, { recursive: true });
const file = path.join(outDir, `bench-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(
  file,
  JSON.stringify(
    {
      at: new Date().toISOString(),
      config: {
        turns: TURNS,
        modes: MODES,
        ratePerMinute: RATE || null,
        prebufferMs: STREAM_PREBUFFER_MS,
        hedgeMs: process.env.LLM_VOICE_HEDGE_MS ?? 'default',
        fishLatency: process.env.FISH_TTS_LATENCY ?? 'default',
        fishModel: process.env.FISH_TTS_MODEL ?? 'default',
      },
      budget: { gate: GATE, p50: P50_BUDGET, p95: P95_BUDGET, pass },
      summary,
      turns,
    },
    null,
    2,
  ),
);

console.log('\n' + JSON.stringify(summary, null, 2));
console.log(
  `\n${pass ? 'PASS' : 'FAIL'}: ${GATE} transcript→first audio p50 ${gated.firstAudioMs.p50}ms (≤${P50_BUDGET}) p95 ${gated.firstAudioMs.p95}ms (≤${P95_BUDGET}), failed ${gated.failed}\n→ ${path.relative(process.cwd(), file)}`,
);
process.exit(pass ? 0 : 1);
