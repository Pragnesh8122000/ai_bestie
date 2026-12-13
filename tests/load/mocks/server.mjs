#!/usr/bin/env node
// Local mock providers speaking each provider's real wire format, so the app's
// real fetch/stream/retry/timeout code is exercised unchanged.
//
//   node tests/load/mocks/server.mjs [--profile normal] [--seed 42]
//
//   :4011  Gemini   OpenAI-compatible POST /v1/chat/completions (SSE)
//   :4012  OpenRouter  same wire format
//   :4013  OpenAI   POST /v1/audio/transcriptions (multipart)
//   :4014  Fish     POST /v1/tts (JSON → mp3)
//
// Control endpoints on every port:
//   GET  /__mock/stats                     counters (requests, in-flight, faults, cancellations)
//   GET  /__mock/requests?nonce=X|since=ms request log (bounded ring buffer)
//   POST /__mock/reset                     zero counters + log
//   POST /__mock/profile?name=P&seed=S     switch profile (re-seeds PRNG)
//   POST /__mock/force?svc=S&fault=F&count=N  next N requests of S get fault F
//
// Abort-aware: when the app closes a connection early the request is logged as
// `cancelled` with the time; a request still working after the app gave up
// would never be logged as cancelled, which is how cancellation bugs show up.
// Never logs request content beyond the nonce marker.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILES, rng as makeRng } from './profiles.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_MP3 = fs.readFileSync(path.resolve(here, '../../fixtures/tts.mp3'));

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};

let profileName = arg('profile', process.env.MOCK_PROFILE || 'normal');
let seed = Number(arg('seed', process.env.MOCK_SEED || 42));
let profile = PROFILES[profileName];
if (!profile) throw new Error(`unknown profile ${profileName}`);
let rand = makeRng(seed);

const SERVICES = ['gemini', 'openrouter', 'openai', 'fish'];
const PORTS = { gemini: 4011, openrouter: 4012, openai: 4013, fish: 4014 };
const HANG_CAP_MS = 120_000;
const LOG_MAX = 100_000;

let counters;
let log;
let forced;
function reset() {
  counters = Object.fromEntries(
    SERVICES.map((s) => [
      s,
      {
        requests: 0,
        inflight: 0,
        maxInflight: 0,
        completed: 0,
        cancelled: 0,
        faults: {},
        hangUnreleased: 0,
        providerMs: 0,
      },
    ]),
  );
  counters.authRejected = 0;
  counters.nonMockKeySeen = 0;
  log = [];
  forced = {};
}
reset();

const cpuStart = { usage: process.cpuUsage(), at: Date.now() };
let lastCpu = { usage: process.cpuUsage(), at: Date.now() };

function pickFault(svc) {
  const f = forced[svc];
  if (f && f.count > 0) {
    f.count--;
    return f.fault;
  }
  const faults = profile.faults || {};
  let r = rand.next();
  for (const [key, p] of Object.entries(faults)) {
    if (r < p) return key.replace(/^rate/, ''); // rate429 → 429
    r -= p;
  }
  return null;
}

const slowdown = () =>
  profile.slowFraction && rand.next() < profile.slowFraction ? profile.slowFactor : 1;

function wait(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const t = setTimeout(() => resolve(true), ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve(false)), { once: true });
  });
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) reject(new Error('too large'));
      else parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

function checkAuth(req, res) {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer sk-mock-')) return true;
  counters.authRejected++;
  if (auth) counters.nonMockKeySeen++; // a real key reaching a mock: count only, never log
  res
    .writeHead(401, { 'Content-Type': 'application/json' })
    .end('{"error":"mock: fake key required"}');
  return false;
}

/** Bookkeeping shared by every mocked request. */
function track(svc, req, res) {
  const c = counters[svc];
  c.requests++;
  c.inflight++;
  c.maxInflight = Math.max(c.maxInflight, c.inflight);
  const ac = new AbortController();
  const entry = { svc, start: Date.now(), nonce: null, outcome: 'pending' };
  if (log.length >= LOG_MAX) log.shift();
  log.push(entry);
  let finished = false;
  const done = (outcome, extra = {}) => {
    if (finished) return;
    finished = true;
    c.inflight--;
    Object.assign(entry, extra, { outcome, end: Date.now(), ms: Date.now() - entry.start });
    if (outcome === 'completed') c.completed++;
  };
  res.on('close', () => {
    if (!res.writableFinished && !finished) {
      ac.abort();
      c.cancelled++;
      done('cancelled', { cancelledAtMs: Date.now() - entry.start });
    }
  });
  return { c, ac, entry, done };
}

function sendFault(fault, res, t) {
  if (!['429', '500', 'hang'].includes(fault)) return false;
  t.c.faults[fault] = (t.c.faults[fault] || 0) + 1;
  t.entry.fault = fault;
  if (fault === '429') {
    res
      .writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' })
      .end('{"error":{"code":429,"message":"mock rate limit"}}');
    t.done('fault');
    return true;
  }
  if (fault === '500') {
    res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"mock 500"}');
    t.done('fault');
    return true;
  }
  if (fault === 'hang') {
    // Never answer. Released only when the app closes the socket (logged as
    // cancelled by track); if it never does, give up after the cap and say so.
    wait(HANG_CAP_MS, t.ac.signal).then((elapsed) => {
      if (!elapsed) return;
      t.c.hangUnreleased++;
      res.writeHead(504).end();
      t.done('hang-unreleased');
    });
    return true;
  }
  return false;
}

// ---------- LLM: OpenAI-compatible chat completions (SSE) ----------
const FILLER = [
  'That sounds like a lot to carry',
  'I am really glad you told me',
  'Tell me a little more about how that felt',
  'You handled that better than you think',
  'Want to talk it through together',
];

async function chat(svc, req, res) {
  if (!checkAuth(req, res)) return;
  const t = track(svc, req, res);
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch {
    res.writeHead(400).end('{"error":"bad json"}');
    return t.done('bad-request');
  }
  if (!body.stream || !Array.isArray(body.messages) || typeof body.model !== 'string') {
    res.writeHead(400).end('{"error":"mock expects stream:true, messages[], model"}');
    return t.done('bad-request');
  }
  const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
  const nonce = /nonce ([a-z0-9]+)/i.exec(lastUser?.content || '')?.[1] || 'greeting';
  Object.assign(t.entry, {
    nonce,
    model: body.model,
    maxTokens: body.max_tokens ?? null,
    messages: body.messages.length,
    promptChars: body.messages.reduce((n, m) => n + String(m.content || '').length, 0),
  });

  const fault = pickFault(svc);
  if (sendFault(fault, res, t)) return;

  const ttft = Math.round(
    rand.lognormal(profile.llm.ttft.median, profile.llm.ttft.p95) * slowdown(),
  );
  if (!(await wait(ttft, t.ac.signal))) return;

  const n = rand.int(...profile.llm.chunks);
  const sentences = Array.from(
    { length: Math.max(2, Math.ceil(n / 2)) },
    (_, i) => `${FILLER[(i + nonce.length) % FILLER.length]}, nonce ${nonce}.`,
  );
  const text = `Okay nonce ${nonce}. ${sentences.join(' ')}`;
  const size = Math.ceil(text.length / n);
  const chunks = Array.from({ length: n }, (_, i) => text.slice(i * size, (i + 1) * size)).filter(
    Boolean,
  );

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Mock-Ttft-Ms': String(ttft),
  });
  let streamMs = 0;
  const frame = (content) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;

  if (fault === 'empty') {
    t.c.faults.empty = (t.c.faults.empty || 0) + 1;
    res.end('data: {"choices":[{"delta":{}}]}\n\ndata: [DONE]\n\n');
    return t.done('fault', { fault, ttftMs: ttft });
  }
  if (fault === 'malformed') {
    t.c.faults.malformed = (t.c.faults.malformed || 0) + 1;
    res.end('data: {"choices":[{"delta":{"content":\n\ndata: not-json\n\ndata: [DONE]\n\n');
    return t.done('fault', { fault, ttftMs: ttft });
  }

  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) {
      const gap = rand.int(...profile.llm.interval);
      streamMs += gap;
      if (!(await wait(gap, t.ac.signal))) return;
    }
    res.write(frame(chunks[i]));
    if (fault === 'truncated' && i >= Math.floor(chunks.length / 2)) {
      t.c.faults.truncated = (t.c.faults.truncated || 0) + 1;
      res.destroy(); // mid-stream disconnect
      return t.done('fault', { fault, ttftMs: ttft });
    }
    if (fault === 'freeze' && i === 0) {
      // Mid-stream freeze: headers + one chunk, then silence on an open socket.
      t.c.faults.freeze = (t.c.faults.freeze || 0) + 1;
      t.entry.fault = 'freeze';
      wait(HANG_CAP_MS, t.ac.signal).then((elapsed) => {
        if (!elapsed) return;
        t.c.hangUnreleased++;
        res.end();
        t.done('hang-unreleased');
      });
      return;
    }
  }
  res.end('data: [DONE]\n\n');
  t.c.providerMs += ttft + streamMs;
  t.done('completed', { ttftMs: ttft, streamMs, replyChars: text.length });
}

// ---------- STT: OpenAI audio transcriptions (multipart) ----------
async function transcribe(req, res) {
  if (!checkAuth(req, res)) return;
  const t = track('openai', req, res);
  const raw = await readBody(req).catch(() => null);
  const ctype = String(req.headers['content-type'] || '');
  if (!raw || !ctype.startsWith('multipart/form-data')) {
    res.writeHead(400).end('{"error":"multipart required"}');
    return t.done('bad-request');
  }
  const latin = raw.toString('latin1');
  if (!latin.includes('name="file"') || !latin.includes('name="model"')) {
    res.writeHead(400).end('{"error":"file and model fields required"}');
    return t.done('bad-request');
  }
  const nonce = /NONCE:([a-z0-9]+)/i.exec(latin)?.[1] || 'none';
  const claimed = /AUDIOMS:(\d+)/.exec(latin)?.[1];
  Object.assign(t.entry, {
    nonce,
    bytes: raw.length,
    fixtureAudioMs: claimed ? Number(claimed) : null,
  });

  const fault = pickFault('openai');
  if (sendFault(fault, res, t)) return;
  const delay = Math.round(rand.lognormal(profile.stt.median, profile.stt.p95) * slowdown());
  if (!(await wait(delay, t.ac.signal))) return;
  if (fault === 'truncated') {
    t.c.faults.truncated = (t.c.faults.truncated || 0) + 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"text":"hel');
    res.destroy();
    return t.done('fault', { fault });
  }
  const payload =
    fault === 'malformed'
      ? '{"text": '
      : JSON.stringify({
          text: fault === 'empty' ? '' : `hey sam nonce ${nonce} how are you today`,
        });
  if (fault) t.c.faults[fault] = (t.c.faults[fault] || 0) + 1;
  res
    .writeHead(200, { 'Content-Type': 'application/json', 'X-Mock-Delay-Ms': String(delay) })
    .end(payload);
  t.c.providerMs += delay;
  t.done(fault ? 'fault' : 'completed', { delayMs: delay, fault });
}

// ---------- TTS: Fish Audio /v1/tts ----------
async function tts(req, res) {
  if (!checkAuth(req, res)) return;
  const t = track('fish', req, res);
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch {
    res.writeHead(400).end('{"error":"bad json"}');
    return t.done('bad-request');
  }
  if (typeof body.text !== 'string' || !body.reference_id || !req.headers.model) {
    res.writeHead(400).end('{"error":"text, reference_id and model header required"}');
    return t.done('bad-request');
  }
  const nonce = /nonce ([a-z0-9]+)/i.exec(body.text)?.[1] || 'none';
  Object.assign(t.entry, { nonce, chars: body.text.length, format: body.format });

  const fault = pickFault('fish');
  if (sendFault(fault, res, t)) return;
  const median = profile.tts.fixed + profile.tts.perChar * body.text.length;
  const delay = Math.round(rand.lognormal(median, median * profile.tts.tail) * slowdown());
  if (!(await wait(delay, t.ac.signal))) return;

  // The nonce rides at the end of the audio bytes (decoders ignore trailing
  // data), because the app forwards the body but not upstream headers.
  const audio = Buffer.concat([FIXTURE_MP3, Buffer.from(`NONCE:${nonce};`, 'latin1')]);
  if (fault === 'empty') {
    t.c.faults.empty = (t.c.faults.empty || 0) + 1;
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end();
    return t.done('fault', { fault, delayMs: delay });
  }
  if (fault === 'truncated') {
    t.c.faults.truncated = (t.c.faults.truncated || 0) + 1;
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(audio.length) });
    res.write(audio.subarray(0, 100));
    res.destroy();
    return t.done('fault', { fault, delayMs: delay });
  }
  if (fault === 'malformed') {
    t.c.faults.malformed = (t.c.faults.malformed || 0) + 1;
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end('<html>not audio</html>');
    return t.done('fault', { fault, delayMs: delay });
  }
  res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'X-Mock-Delay-Ms': String(delay) }).end(audio);
  t.c.providerMs += delay;
  t.done('completed', { delayMs: delay });
}

// ---------- control ----------
function control(req, res, url) {
  const json = (obj, status = 200) =>
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
  if (url.pathname === '/__mock/stats') {
    const now = Date.now();
    const total = process.cpuUsage(cpuStart.usage);
    const since = process.cpuUsage(lastCpu.usage);
    const cpuPct = (u, ms) => Math.round(((u.user + u.system) / 1000 / (ms || 1)) * 1000) / 10;
    const body = {
      ts: now,
      profile: profileName,
      seed,
      counters,
      cpuPercentSinceLastScrape: cpuPct(since, now - lastCpu.at),
      cpuPercentLifetime: cpuPct(total, now - cpuStart.at),
      rss: process.memoryUsage().rss,
    };
    lastCpu = { usage: process.cpuUsage(), at: now };
    return json(body);
  }
  if (url.pathname === '/__mock/requests') {
    const nonce = url.searchParams.get('nonce');
    const since = Number(url.searchParams.get('since') || 0);
    return json(log.filter((e) => (nonce ? e.nonce === nonce : e.start >= since)));
  }
  if (req.method === 'POST' && url.pathname === '/__mock/reset') {
    reset();
    return json({ ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/__mock/profile') {
    const name = url.searchParams.get('name') || profileName;
    if (!PROFILES[name]) return json({ error: 'unknown profile' }, 400);
    profileName = name;
    profile = PROFILES[name];
    seed = Number(url.searchParams.get('seed') || seed);
    rand = makeRng(seed);
    return json({ ok: true, profile: profileName, seed });
  }
  if (req.method === 'POST' && url.pathname === '/__mock/force') {
    const svc = url.searchParams.get('svc');
    if (!SERVICES.includes(svc)) return json({ error: 'unknown svc' }, 400);
    forced[svc] = {
      fault: url.searchParams.get('fault'),
      count: Number(url.searchParams.get('count') || 1),
    };
    return json({ ok: true, forced });
  }
  return json({ error: 'not found' }, 404);
}

const handlers = {
  gemini: (req, res) => chat('gemini', req, res),
  openrouter: (req, res) => chat('openrouter', req, res),
  openai: transcribe,
  fish: tts,
};
const ROUTES = {
  gemini: '/v1/chat/completions',
  openrouter: '/v1/chat/completions',
  openai: '/v1/audio/transcriptions',
  fish: '/v1/tts',
};

for (const svc of SERVICES) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/__mock/')) return control(req, res, url);
    if (req.method === 'POST' && url.pathname === ROUTES[svc]) {
      return handlers[svc](req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
    }
    res.writeHead(404).end();
  });
  server.keepAliveTimeout = 65_000;
  server.listen(PORTS[svc], '127.0.0.1');
}
console.log(
  `mock providers up (profile=${profileName}, seed=${seed}) on ${Object.values(PORTS).join(', ')}`,
);
