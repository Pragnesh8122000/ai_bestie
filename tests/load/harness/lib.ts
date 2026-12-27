// Load-test harness library. Runs with `npx tsx` so it can reuse the real
// client SpeechChunker (the same chunking the browser applies before TTS).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MongoClient, ObjectId } from 'mongodb';
import { SpeechChunker } from '../../../client/src/utils/speechChunker';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '../../..');
export const API = process.env.LT_API || 'http://127.0.0.1:3101';
export const STATS = process.env.LT_STATS || 'http://127.0.0.1:3901/__loadtest/stats';
export const MOCK = process.env.LT_MOCK || 'http://127.0.0.1:4011';

const envFile = fs.readFileSync(path.join(ROOT, 'tests/load/.env.loadtest'), 'utf8');
const ENV = Object.fromEntries(
  envFile
    .split('\n')
    .filter((l) => l && !l.startsWith('#') && l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const SPEECH_WAV = fs.readFileSync(path.join(ROOT, 'tests/fixtures/speech.wav'));

// ---------- seeded randomness for think time ----------
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () =>
    Math.sqrt(-2 * Math.log(Math.max(next(), 1e-12))) * Math.cos(2 * Math.PI * next());
  return {
    next,
    lognormal: (m: number, q: number) => m * Math.exp((Math.log(q / m) / 1.645) * normal()),
  };
}

// ---------- users & auth (locally minted HS256 JWT, same as utils/jwt.ts) ----------
const b64 = (v: object | Buffer) =>
  (Buffer.isBuffer(v) ? v : Buffer.from(JSON.stringify(v))).toString('base64url');

export function mintToken(userId: string, expiresInSec = 86_400, secret = ENV.JWT_SECRET): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ id: userId, iat: now, exp: now + expiresInSec });
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export interface User {
  id: string;
  token: string;
  ip: string;
  conversationId?: string;
}

// requireAuth only accepts tokens for users that exist (audit F-014), so each
// virtual user gets a real document in the throwaway load-test database.
// newUser() stays synchronous for the callers; every harness request waits
// for pending inserts first (see the fetch wrapper below).
let mongo: Promise<MongoClient> | null = null;
const pendingUsers = new Set<Promise<unknown>>();
function insertUser(id: string): void {
  const uri = ENV.MONGODB_URI;
  if (!uri || !/^mongodb:\/\/127\.0\.0\.1[:/]/.test(uri)) {
    throw new Error('load-test MONGODB_URI must point at 127.0.0.1');
  }
  mongo ??= new MongoClient(uri).connect();
  const p = mongo
    .then((c) =>
      c
        .db()
        .collection('users')
        .insertOne({
          _id: new ObjectId(id),
          email: `lt-${id}@loadtest.invalid`,
          name: 'Load Test',
          authProviders: ['password'],
          tokenVersion: 0,
          preferences: { theme: 'system', notifications: true },
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
    )
    .finally(() => {
      pendingUsers.delete(p);
      // Close the client once inserts go quiet, so it never keeps the
      // harness process alive after a run; the next newUser() reconnects.
      clearTimeout(idleClose);
      if (!pendingUsers.size) idleClose = setTimeout(() => void closeUserDb(), 1_000);
    });
  pendingUsers.add(p);
}
let idleClose: ReturnType<typeof setTimeout> | undefined;
const rawFetch = globalThis.fetch;
globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
  if (pendingUsers.size) await Promise.all([...pendingUsers]);
  return rawFetch(...args);
}) as typeof fetch;
export async function closeUserDb(): Promise<void> {
  const client = mongo;
  mongo = null;
  if (client) await (await client).close();
}

export function newUser(i: number): User {
  const id = crypto.randomBytes(12).toString('hex');
  insertUser(id);
  return {
    id,
    token: mintToken(id),
    ip: `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${(i & 255) + 1}`,
  };
}

export const headers = (u: User, extra: Record<string, string> = {}) => ({
  Cookie: `token=${u.token}`,
  // Distinct client per virtual user (the app trusts one proxy hop).
  'X-Forwarded-For': u.ip,
  ...extra,
});

export async function api(
  u: User,
  method: string,
  p: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const t0 = performance.now();
  const res = await fetch(API + p, {
    method,
    headers: headers(
      u,
      body !== undefined ? { 'Content-Type': 'application/json', ...extra } : extra,
    ),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, json, text, ms: performance.now() - t0, headers: res.headers };
}

export async function openConversation(u: User): Promise<string> {
  const r = await api(u, 'GET', '/api/conversations/default');
  if (r.status !== 200) throw new Error(`default conversation: HTTP ${r.status}`);
  u.conversationId = r.json.data.conversation.id;
  return u.conversationId!;
}

// ---------- one voice turn ----------
export interface TurnResult {
  user: string;
  nonce: string;
  serverStt: boolean;
  startedAt: number;
  ok: boolean;
  error?: string;
  // ms offsets from turn start
  sttMs?: number;
  sendAt?: number;
  headersMs?: number; // from send
  firstEventMs?: number; // from send
  firstTokenMs?: number; // from send
  doneMs?: number; // from send
  ttsFirstStartMs?: number; // from turn start
  firstAudioMs?: number; // from turn start: first TTS chunk received (E2E latency)
  ttsDoneMs?: number; // from turn start
  playbackEndMs?: number; // from turn start (simulated audio duration)
  totalMs?: number;
  sseEvents: number;
  heartbeats: number;
  tokens: number;
  replyChars: number;
  ttsChunks: number;
  ttsStatus: Record<string, number>;
  ttsRetries: number;
  ttsFirstMs?: number; // latency of the first TTS request itself
  crossNonce: string[]; // nonces seen that are not ours (must stay empty)
  sseOrderOk: boolean;
  sttStatus?: number;
  chatStatus?: number;
}

const AUDIO_MS_PER_CHAR = 65; // ≈ real Fish mp3 duration (47 KB ≈ 2.9 s for ~49 chars)

export function makeNonce(): string {
  return crypto.randomBytes(6).toString('hex');
}

function nonceIssues(text: string, nonce: string): string[] {
  const seen = [...text.matchAll(/nonce ([a-z0-9]+)/gi)].map((m) => m[1]);
  return seen.filter((n) => n !== nonce);
}

export async function voiceTurn(
  u: User,
  opts: { serverStt?: boolean; nonce?: string; abortAfterMs?: number; ttsDepth?: number } = {},
): Promise<TurnResult> {
  const nonce = opts.nonce ?? makeNonce();
  const turnId = crypto.randomUUID();
  const t0 = performance.now();
  const at = () => performance.now() - t0;
  const r: TurnResult = {
    user: u.id,
    nonce,
    serverStt: Boolean(opts.serverStt),
    startedAt: Date.now(),
    ok: false,
    sseEvents: 0,
    heartbeats: 0,
    tokens: 0,
    replyChars: 0,
    ttsChunks: 0,
    ttsStatus: {},
    ttsRetries: 0,
    crossNonce: [],
    sseOrderOk: true,
  };

  try {
    // 1. STT (server fallback path only; the default browser path sends text).
    let message = `hey sam nonce ${nonce} how are you today`;
    if (opts.serverStt) {
      const marker = Buffer.from(`NONCE:${nonce};AUDIOMS:1500;`, 'latin1');
      const res = await fetch(`${API}/api/transcriptions`, {
        method: 'POST',
        headers: headers(u, {
          'Content-Type': 'audio/wav',
          'X-Audio-Duration-Ms': '1500',
          'X-Voice-Turn': turnId,
        }),
        body: Buffer.concat([SPEECH_WAV, marker]),
      });
      r.sttStatus = res.status;
      const json: any = await res.json().catch(() => null);
      r.sttMs = at();
      if (res.status !== 200) throw new Error(`stt HTTP ${res.status}`);
      message = json.data.text;
      r.crossNonce.push(...nonceIssues(message, nonce));
    }

    // 2. Chat SSE stream, feeding the real SpeechChunker as tokens arrive.
    const chunker = new SpeechChunker();
    const ttsQueue: string[] = [];
    let streamDone = false;
    let wake: (() => void) | null = null;
    const notify = () => {
      wake?.();
      wake = null;
    };

    // TTS pipeline (mirrors client/src/utils/tts.ts): up to `depth` requests
    // in flight, started as soon as a chunk is ready; results consumed in order.
    const depth = opts.ttsDepth ?? 2;
    let playCursor = 0;
    let started = 0;
    let inFlight = 0;
    const results: Promise<{ ok: boolean; chars: number }>[] = [];
    const ttsOne = async (text: string, index: number) => {
      if (r.ttsFirstStartMs === undefined) r.ttsFirstStartMs = at();
      const t1 = performance.now();
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await fetch(`${API}/api/tts`, {
          method: 'POST',
          headers: headers(u, {
            'Content-Type': 'application/json',
            'X-Voice-Turn': turnId,
            'X-TTS-Chunk': String(index),
          }),
          body: JSON.stringify({ text }),
        });
        const buf = Buffer.from(await res.arrayBuffer());
        r.ttsStatus[res.status] = (r.ttsStatus[res.status] || 0) + 1;
        if (res.status === 200) {
          const got = /NONCE:([a-z0-9]+);/.exec(buf.toString('latin1'))?.[1];
          const expected = /nonce ([a-z0-9]+)/i.test(text) ? nonce : 'none';
          if (got && got !== expected) r.crossNonce.push(`tts:${got}`);
          if (index === 0) r.ttsFirstMs = performance.now() - t1;
          return { ok: true, chars: text.length };
        }
        const retryAfter = Number(res.headers.get('retry-after'));
        if (attempt === 0 && res.status === 503 && retryAfter > 0) {
          r.ttsRetries++;
          await new Promise((ok) => setTimeout(ok, retryAfter * 1000));
          continue;
        }
        break; // client skips the chunk
      }
      return { ok: false, chars: text.length };
    };
    const fill = () => {
      while (inFlight < depth && started < ttsQueue.length) {
        const i = started++;
        inFlight++;
        r.ttsChunks++;
        results[i] = ttsOne(ttsQueue[i], i).finally(() => {
          inFlight--;
          fill();
        });
      }
      notify();
    };
    const ttsWorker = (async () => {
      for (let i = 0; ; i++) {
        while (!results[i]) {
          if (streamDone && i >= ttsQueue.length) {
            r.ttsDoneMs = at();
            return;
          }
          await new Promise<void>((ok) => (wake = ok));
        }
        const done = await results[i];
        const now = at();
        if (done.ok) {
          if (r.firstAudioMs === undefined) r.firstAudioMs = now;
          playCursor = Math.max(playCursor, now) + done.chars * AUDIO_MS_PER_CHAR;
        }
      }
    })();

    r.sendAt = at();
    const ac = new AbortController();
    if (opts.abortAfterMs !== undefined) setTimeout(() => ac.abort(), opts.abortAfterMs);
    const res = await fetch(`${API}/api/conversations/${u.conversationId}/messages/stream`, {
      method: 'POST',
      headers: headers(u, { 'Content-Type': 'application/json', 'X-Voice-Turn': turnId }),
      body: JSON.stringify({ message, voiceMode: true }),
      signal: ac.signal,
    });
    r.chatStatus = res.status;
    r.headersMs = at() - r.sendAt;
    if (res.status !== 200 || !res.body) throw new Error(`chat HTTP ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let reply = '';
    let phase = 0; // 0 none, 1 thinking, 2 speaking, 3 idle, 4 done
    let errorEvent: string | undefined;
    const advance = (p: number) => {
      if (p < phase) r.sseOrderOk = false;
      phase = p;
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const frames = buf.split('\n\n');
      buf = frames.pop() || '';
      for (const f of frames) {
        if (f.startsWith(':')) {
          r.heartbeats++;
          continue;
        }
        const line = f.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        const ev = JSON.parse(line.slice(5));
        r.sseEvents++;
        if (r.firstEventMs === undefined) r.firstEventMs = at() - r.sendAt;
        if (ev.type === 'state')
          advance({ thinking: 1, speaking: 2, idle: 3 }[ev.state as string] ?? phase);
        else if (ev.type === 'token') {
          if (phase !== 2) r.sseOrderOk = false;
          if (r.firstTokenMs === undefined) r.firstTokenMs = at() - r.sendAt;
          r.tokens++;
          reply += ev.content;
          ttsQueue.push(...chunker.push(ev.content));
          fill();
        } else if (ev.type === 'done') advance(4);
        else if (ev.type === 'error') errorEvent = ev.code || ev.message;
      }
    }
    r.doneMs = at() - r.sendAt;
    ttsQueue.push(...chunker.flush());
    streamDone = true;
    fill();
    r.replyChars = reply.length;
    r.crossNonce.push(...nonceIssues(reply, nonce));
    await ttsWorker;
    r.playbackEndMs = Math.max(playCursor, r.ttsDoneMs ?? 0);
    if (errorEvent) throw new Error(`sse error ${errorEvent}`);
    if (phase !== 4) throw new Error('stream ended without done');
    r.ok = r.crossNonce.length === 0 && r.sseOrderOk && reply.length > 0;
    if (!r.ok && !r.error) r.error = r.crossNonce.length ? 'cross-session nonce' : 'bad stream';
  } catch (e) {
    r.error = (e as Error).name === 'AbortError' ? 'aborted' : (e as Error).message;
  }
  r.totalMs = at();
  return r;
}

// ---------- sampling ----------
export interface Sample {
  t: number;
  server: any;
  mock: any;
  hostCpuPercent: number;
  generatorCpuPercent: number;
  activeVus: number;
}

export function startSampler(intervalMs = 1000, getActive: () => number = () => 0) {
  const samples: Sample[] = [];
  let prevCpu = os.cpus().map((c) => c.times);
  let prevGen = process.cpuUsage();
  let prevAt = Date.now();
  // Prime the per-scrape CPU windows.
  void fetch(`${STATS}?reset=1`).catch(() => null);
  void fetch(`${MOCK}/__mock/stats`).catch(() => null);
  const timer = setInterval(async () => {
    const now = Date.now();
    const cpus = os.cpus().map((c) => c.times);
    let idle = 0;
    let total = 0;
    cpus.forEach((c, i) => {
      const p = prevCpu[i];
      const t =
        c.user + c.nice + c.sys + c.idle + c.irq - (p.user + p.nice + p.sys + p.idle + p.irq);
      total += t;
      idle += c.idle - p.idle;
    });
    prevCpu = cpus;
    const gen = process.cpuUsage(prevGen);
    prevGen = process.cpuUsage();
    const genPct = ((gen.user + gen.system) / 1000 / (now - prevAt)) * 100;
    prevAt = now;
    const [server, mock] = await Promise.all([
      fetch(`${STATS}?reset=1`)
        .then((r) => r.json())
        .catch(() => null),
      fetch(`${MOCK}/__mock/stats`)
        .then((r) => r.json())
        .catch(() => null),
    ]);
    samples.push({
      t: now,
      server,
      mock: mock && { cpu: mock.cpuPercentSinceLastScrape, rss: mock.rss, counters: mock.counters },
      hostCpuPercent: total ? Math.round((1 - idle / total) * 1000) / 10 : 0,
      generatorCpuPercent: Math.round(genPct * 10) / 10,
      activeVus: getActive(),
    });
  }, intervalMs);
  return { samples, stop: () => clearInterval(timer) };
}

// ---------- stats helpers ----------
export function pct(values: (number | undefined)[], p: number): number | null {
  const v = values.filter((x): x is number => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return null;
  return Math.round(v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)] * 10) / 10;
}

export function summary(values: (number | undefined)[]) {
  const v = values.filter((x): x is number => typeof x === 'number');
  return {
    n: v.length,
    min: v.length ? Math.round(Math.min(...v)) : null,
    p50: pct(v, 50),
    p90: pct(v, 90),
    p95: pct(v, 95),
    p99: pct(v, 99),
    max: v.length ? Math.round(Math.max(...v)) : null,
  };
}

export async function mockReset() {
  await fetch(`${MOCK}/__mock/reset`, { method: 'POST' });
}
export async function mockProfile(name: string, seed: number) {
  await fetch(`${MOCK}/__mock/profile?name=${name}&seed=${seed}`, { method: 'POST' });
}
export async function mockStats() {
  return (await fetch(`${MOCK}/__mock/stats`)).json();
}
export async function mockRequests(query: string) {
  return (await fetch(`${MOCK}/__mock/requests?${query}`)).json();
}
export async function serverStats() {
  return (await fetch(STATS)).json();
}

export function gitSha(): string {
  try {
    const sha = execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim();
    const dirty = execSync('git status --porcelain -- server tests', { cwd: ROOT })
      .toString()
      .trim();
    return dirty ? `${sha}+dirty` : sha;
  } catch {
    return 'unknown';
  }
}

export function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

export function save(phase: string, name: string, data: object): string {
  const dir = path.join(ROOT, 'audit/results', phase);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return path.relative(ROOT, file);
}

export const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

// ---------- exact provider time vs application overhead ----------
export interface TurnTiming {
  nonce: string;
  serverStt: boolean;
  sttProviderMs?: number;
  sttOverheadMs?: number;
  llmTtftProviderMs?: number;
  llmOverheadMs?: number; // send → first token, minus the mock's injected TTFT
  llmUpstreamCalls: number;
  chunkerWaitMs?: number; // first token → first TTS request (paced by LLM chunks)
  ttsProviderMs?: number; // first chunk's injected delay
  ttsOverheadMs?: number; // first TTS request latency minus that delay (queue wait shows here)
  firstAudioMs?: number;
  providerCriticalMs?: number;
  appOverheadMs?: number; // firstAudio − provider critical path − chunker wait
}

/** Join turns to the mock's request log (by nonce) so overhead is exact, not estimated. */
export async function providerTimings(turns: TurnResult[], sinceMs: number): Promise<TurnTiming[]> {
  const log: any[] = await mockRequests(`since=${sinceMs}`);
  const by = new Map<string, any[]>();
  for (const e of log) {
    if (!e.nonce) continue;
    if (!by.has(e.nonce)) by.set(e.nonce, []);
    by.get(e.nonce)!.push(e);
  }
  return turns
    .filter((t) => t.ok)
    .map((t) => {
      const entries = by.get(t.nonce) ?? [];
      const llm = entries.filter((e) => e.svc === 'gemini' || e.svc === 'openrouter');
      const win = llm.find((e) => e.outcome === 'completed');
      const sttE = entries.find((e) => e.svc === 'openai' && e.outcome === 'completed');
      const fish = entries
        .filter((e) => e.svc === 'fish' && e.outcome === 'completed')
        .sort((a, b) => a.start - b.start)[0];
      const r: TurnTiming = {
        nonce: t.nonce,
        serverStt: t.serverStt,
        llmUpstreamCalls: llm.length,
        firstAudioMs: t.firstAudioMs,
      };
      if (sttE && t.sttMs !== undefined) {
        r.sttProviderMs = sttE.delayMs;
        r.sttOverheadMs = Math.round(t.sttMs - sttE.delayMs);
      }
      if (win && t.firstTokenMs !== undefined) {
        r.llmTtftProviderMs = win.ttftMs;
        r.llmOverheadMs = Math.round(t.firstTokenMs - win.ttftMs);
      }
      if (
        t.ttsFirstStartMs !== undefined &&
        t.sendAt !== undefined &&
        t.firstTokenMs !== undefined
      ) {
        r.chunkerWaitMs = Math.round(t.ttsFirstStartMs - t.sendAt - t.firstTokenMs);
      }
      if (fish && t.ttsFirstMs !== undefined) {
        r.ttsProviderMs = fish.delayMs;
        r.ttsOverheadMs = Math.round(t.ttsFirstMs - fish.delayMs);
      }
      if (t.firstAudioMs !== undefined && win && fish && r.chunkerWaitMs !== undefined) {
        r.providerCriticalMs = (r.sttProviderMs ?? 0) + win.ttftMs + fish.delayMs;
        r.appOverheadMs = Math.round(t.firstAudioMs - r.providerCriticalMs - r.chunkerWaitMs);
      }
      return r;
    });
}
