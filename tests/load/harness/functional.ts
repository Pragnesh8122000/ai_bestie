// Phase 4: functional & negative API tests, table-driven, against mocks.
//   npx tsx tests/load/harness/functional.ts [--only <prefix>]
// Each case asserts status/shape, no stack traces or secrets in the body, the
// server staying up, and no leaked in-flight work (server requests, mock calls).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  API,
  MOCK,
  ROOT,
  api,
  gitSha,
  headers,
  mintToken,
  mockReset,
  mockRequests,
  mockStats,
  newUser,
  openConversation,
  save,
  serverStats,
  sleep,
  stamp,
  type User,
} from './lib';

const SPEECH_WAV = fs.readFileSync(path.join(ROOT, 'tests/fixtures/speech.wav'));
const SERVER_LOG = path.join(ROOT, 'tests/load/.data/logs/server.log');
const LEAK = /\bat .+:\d+:\d+\)?|node_modules|\/Users\/|sk-mock|JWT_SECRET|mongodb:\/\/|loadtest-jwt/;

// Random base so client IPs differ between runs (auth limiter remembers IPs for 10 min).
let userSeq = 500_000 + Math.floor(Math.random() * 4_000_000);
const fresh = () => newUser(userSeq++);
async function freshWithConv(): Promise<User> {
  const u = fresh();
  await openConversation(u);
  return u;
}

async function force(svc: string, fault: string, count = 1) {
  await fetch(`${MOCK}/__mock/force?svc=${svc}&fault=${fault}&count=${count}`, { method: 'POST' });
}
async function unforce() {
  for (const svc of ['gemini', 'openrouter', 'openai', 'fish']) await force(svc, 'none', 0);
}

interface Sse {
  status: number;
  contentType: string | null;
  contentEncoding: string | null;
  events: any[];
  heartbeats: number;
  reply: string;
  error?: string;
  ms: number;
  body?: string;
  aborted?: boolean;
}

async function stream(
  u: User,
  convId: string | undefined,
  body: unknown,
  o: { greeting?: boolean; abortAfterMs?: number; raw?: string; timeoutMs?: number } = {},
): Promise<Sse> {
  const t0 = performance.now();
  const ac = new AbortController();
  if (o.abortAfterMs !== undefined) setTimeout(() => ac.abort(), o.abortAfterMs);
  const kill = setTimeout(() => ac.abort(), o.timeoutMs ?? 45_000);
  const out: Sse = {
    status: 0,
    contentType: null,
    contentEncoding: null,
    events: [],
    heartbeats: 0,
    reply: '',
    ms: 0,
  };
  try {
    const res = await fetch(
      `${API}/api/conversations/${convId}/${o.greeting ? 'greeting' : 'messages'}/stream`,
      {
        method: 'POST',
        headers: headers(u, { 'Content-Type': 'application/json' }),
        body: o.raw ?? JSON.stringify(body),
        signal: ac.signal,
      },
    );
    out.status = res.status;
    out.contentType = res.headers.get('content-type');
    out.contentEncoding = res.headers.get('content-encoding');
    if (!out.contentType?.includes('text/event-stream')) {
      out.body = await res.text();
    } else {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const frames = buf.split('\n\n');
        buf = frames.pop() || '';
        for (const f of frames) {
          if (f.startsWith(':')) {
            out.heartbeats++;
            continue;
          }
          const line = f.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          const ev = JSON.parse(line.slice(5));
          ev.atMs = Math.round(performance.now() - t0);
          out.events.push(ev);
          if (ev.type === 'token') out.reply += ev.content;
          if (ev.type === 'error') out.error = ev.code || ev.message;
        }
      }
    }
  } catch (e) {
    out.aborted = (e as Error).name === 'AbortError';
    if (!out.aborted) out.error = (e as Error).message;
  }
  clearTimeout(kill);
  out.ms = Math.round(performance.now() - t0);
  return out;
}

async function raw(
  u: User | null,
  method: string,
  p: string,
  body?: Buffer | string,
  extra: Record<string, string> = {},
  timeoutMs = 30_000,
) {
  const t0 = performance.now();
  const ac = new AbortController();
  const kill = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(API + p, {
      method,
      headers: u ? headers(u, extra) : extra,
      body,
      signal: ac.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      headers: res.headers,
      buf,
      text: buf.toString('utf8'),
      ms: Math.round(performance.now() - t0),
      aborted: false,
    };
  } catch (e) {
    return {
      status: 0,
      headers: new Headers(),
      buf: Buffer.alloc(0),
      text: '',
      ms: Math.round(performance.now() - t0),
      aborted: (e as Error).name === 'AbortError',
    };
  } finally {
    clearTimeout(kill);
  }
}

const unhandledInLog = () =>
  (fs.readFileSync(SERVER_LOG, 'utf8').match(/Unhandled error:|UnhandledPromiseRejection|uncaught/gi) || [])
    .length;

async function settle(maxMs = 5000) {
  const t0 = Date.now();
  let server: any;
  let mock: any;
  while (Date.now() - t0 < maxMs) {
    server = await serverStats();
    mock = await mockStats();
    const a = server.activeRequests;
    const busy = a.chatStream + a.tts + a.stt;
    const inflight = ['gemini', 'openrouter', 'openai', 'fish'].reduce(
      (n, s) => n + mock.counters[s].inflight,
      0,
    );
    if (busy === 0 && inflight === 0) return { leaked: false, server, mock };
    await sleep(100);
  }
  return { leaked: true, server, mock };
}

interface CaseResult {
  id: string;
  area: string;
  name: string;
  pass: boolean;
  expected: string;
  observed: string;
  ms: number;
  notes?: string;
  leakInBody?: boolean;
  leakedWork?: boolean;
  newUnhandledErrors?: number;
  finding?: string;
}

type CaseFn = () => Promise<{ pass: boolean; observed: string; notes?: string; body?: string; finding?: string }>;
const cases: { id: string; area: string; name: string; expected: string; fn: CaseFn; settleMs?: number }[] = [];
const add = (id: string, area: string, name: string, expected: string, fn: CaseFn, settleMs?: number) =>
  cases.push({ id, area, name, expected, fn, settleMs });

const is = (status: number, ...want: number[]) => want.includes(status);
const short = (s: string | undefined) => (s ?? '').slice(0, 160);

// ---------------- AUTH ----------------
const tokenCase = (id: string, name: string, token: () => string) =>
  add(id, 'auth', name, '401', async () => {
    const u = fresh();
    u.token = token();
    const r = await api(u, 'GET', '/api/conversations/default');
    const s = await stream(u, '0'.repeat(24), { message: 'hi' });
    return {
      pass: r.status === 401 && s.status === 401,
      observed: `GET ${r.status}, stream ${s.status}`,
      body: r.text + (s.body ?? ''),
    };
  });
tokenCase('A1', 'no cookie', () => '');
tokenCase('A2', 'garbage token', () => 'not.a.jwt');
tokenCase('A3', 'expired token', () => mintToken(crypto.randomBytes(12).toString('hex'), -60));
tokenCase('A4', 'token signed with another secret', () =>
  mintToken(crypto.randomBytes(12).toString('hex'), 3600, 'some-other-secret'),
);
tokenCase('A5', 'alg:none token', () => {
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'none', typ: 'JWT' })}.${b({ id: crypto.randomBytes(12).toString('hex') })}.`;
});
add('A6', 'auth', 'valid token for a user id that was never registered', 'judgment: 401 ideal; 200 means no user check', async () => {
  const u = fresh();
  const r = await api(u, 'GET', '/api/conversations/default');
  const me = await api(u, 'GET', '/api/auth/me');
  return {
    pass: true,
    observed: `GET /default ${r.status}, /auth/me ${me.status}`,
    notes:
      r.status === 200
        ? 'requireAuth never checks the user exists: a token for a deleted/unknown user still creates personas and conversations'
        : undefined,
    body: r.text + me.text,
  };
});
add('A7', 'auth', 'register → logout → reuse old token', 'judgment: 401 ideal; 200 = no revocation (C-13)', async () => {
  const u = fresh();
  const email = `lt-${crypto.randomBytes(4).toString('hex')}@example.test`;
  const reg = await raw(u, 'POST', '/api/auth/register', JSON.stringify({ email, password: 'password123', name: 'LT' }), {
    'Content-Type': 'application/json',
  });
  const cookie = /token=([^;]+)/.exec(reg.headers.get('set-cookie') || '')?.[1] || '';
  const real: User = { ...u, token: cookie };
  const out = await raw(real, 'POST', '/api/auth/logout', '{}', { 'Content-Type': 'application/json' });
  const after = await api(real, 'GET', '/api/auth/me');
  return {
    pass: reg.status === 201 && out.status === 200,
    observed: `register ${reg.status}, logout ${out.status}, /me with old token ${after.status}`,
    finding: after.status === 200 ? 'C-13 confirmed: token still valid after logout' : undefined,
    body: reg.text + after.text,
  };
});
add('A8', 'auth', 'register validation / duplicate / wrong password', '400, 409, 401', async () => {
  const u = fresh();
  const email = `lt-${crypto.randomBytes(4).toString('hex')}@example.test`;
  const j = { 'Content-Type': 'application/json' };
  const bad = await raw(u, 'POST', '/api/auth/register', JSON.stringify({ email: 'nope', password: 'x', name: '' }), j);
  const ok = await raw(u, 'POST', '/api/auth/register', JSON.stringify({ email, password: 'password123', name: 'LT' }), j);
  const dup = await raw(u, 'POST', '/api/auth/register', JSON.stringify({ email, password: 'password123', name: 'LT' }), j);
  const wrong = await raw(u, 'POST', '/api/auth/login', JSON.stringify({ email, password: 'wrongpass1' }), j);
  return {
    pass: bad.status === 400 && ok.status === 201 && dup.status === 409 && wrong.status === 401,
    observed: `${bad.status}, ${ok.status}, ${dup.status}, ${wrong.status}`,
    body: bad.text + dup.text + wrong.text,
  };
});
add('A9', 'auth', '6 login attempts from one IP', '6th → 429 (5 per 10 min)', async () => {
  const u = fresh();
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    const r = await raw(u, 'POST', '/api/auth/login', JSON.stringify({ email: 'x@example.test', password: 'nope1234' }), {
      'Content-Type': 'application/json',
    });
    statuses.push(r.status);
  }
  return { pass: statuses[5] === 429 && statuses.slice(0, 5).every((s) => s === 401), observed: statuses.join(',') };
});

// ---------------- RATE LIMIT KEYING (C-01) ----------------
add('R1', 'ratelimit', 'one user, one IP, 12 × GET /api/personas', '429 after 10', async () => {
  const u = fresh();
  const s: number[] = [];
  for (let i = 0; i < 12; i++) s.push((await api(u, 'GET', '/api/personas')).status);
  return { pass: s.slice(0, 10).every((x) => x === 200) && s[10] === 429, observed: s.join(',') };
});
add('R2', 'ratelimit', 'one user, 12 different IPs', 'judgment: per-user limiter would 429; per-IP will not', async () => {
  const u = fresh();
  const s: number[] = [];
  for (let i = 0; i < 12; i++) {
    u.ip = `172.16.${i}.${userSeq % 250}`;
    s.push((await api(u, 'GET', '/api/personas')).status);
  }
  const bypass = !s.includes(429);
  return {
    pass: true,
    observed: s.join(','),
    finding: bypass ? 'C-01 confirmed: global /api limiter is keyed by IP, not user' : undefined,
  };
});
add('R3', 'ratelimit', 'two users behind one IP (shared proxy/NAT)', 'judgment: shared bucket = users throttle each other', async () => {
  const a = fresh();
  const b = fresh();
  b.ip = a.ip;
  for (let i = 0; i < 10; i++) await api(a, 'GET', '/api/personas');
  const rb = await api(b, 'GET', '/api/personas');
  return {
    pass: true,
    observed: `user B first request → ${rb.status}`,
    finding: rb.status === 429 ? 'C-01: users sharing an IP share one 10/10s bucket' : undefined,
  };
});
add('R4', 'ratelimit', '21 chat streams in one minute, one user', '21st → 429 (20/min/user)', async () => {
  const u = await freshWithConv();
  const res = await Promise.all(
    Array.from({ length: 21 }, (_, i) => stream(u, u.conversationId, { message: `rapid ${i}`, voiceMode: true })),
  );
  const s = res.map((r) => r.status);
  const n429 = s.filter((x) => x === 429).length;
  return { pass: n429 === 1 && s.filter((x) => x === 200).length === 20, observed: `200×${s.filter((x) => x === 200).length}, 429×${n429}` };
}, 8000);

// ---------------- IDOR ----------------
add('I1', 'idor', "user B reads/streams/renames/deletes user A's conversation", 'all 404, A intact, no LLM call', async () => {
  const a = await freshWithConv();
  const b = await freshWithConv();
  await mockReset();
  const g = await api(b, 'GET', `/api/conversations/${a.conversationId}`);
  const s = await stream(b, a.conversationId, { message: 'steal nonce idor1', voiceMode: true });
  const p = await api(b, 'PATCH', `/api/conversations/${a.conversationId}`, { title: 'pwned' });
  const d = await api(b, 'DELETE', `/api/conversations/${a.conversationId}`);
  const gr = await stream(b, a.conversationId, {}, { greeting: true });
  const still = await api(a, 'GET', `/api/conversations/${a.conversationId}`);
  const m = await mockStats();
  const llm = m.counters.gemini.requests + m.counters.openrouter.requests;
  return {
    pass: [g.status, s.status, p.status, d.status, gr.status].every((x) => x === 404) && still.status === 200 && still.json.data.conversation.title !== 'pwned' && llm === 0,
    observed: `GET ${g.status}, stream ${s.status}, PATCH ${p.status}, DELETE ${d.status}, greeting ${gr.status}; A still ${still.status}; LLM calls ${llm}`,
    body: g.text + (s.body ?? '') + p.text + d.text,
  };
});
add('I2', 'idor', "user B reads/edits/deletes user A's persona", 'all 404', async () => {
  const a = fresh();
  const def = await api(a, 'GET', '/api/conversations/default');
  const pid = def.json.data.persona.id;
  const b = fresh();
  const g = await api(b, 'GET', `/api/personas/${pid}`);
  const p = await api(b, 'PATCH', `/api/personas/${pid}`, { name: 'pwned' });
  const d = await api(b, 'DELETE', `/api/personas/${pid}`);
  const o = await api(b, 'POST', `/api/conversations/persona/${pid}/open`, {});
  const c = await api(b, 'POST', '/api/conversations', { personaId: pid });
  return {
    pass: [g.status, p.status, d.status, o.status, c.status].every((x) => x === 404),
    observed: `GET ${g.status}, PATCH ${p.status}, DELETE ${d.status}, open ${o.status}, create-conv ${c.status}`,
    body: g.text + p.text + d.text,
  };
});

// ---------------- STREAM VALIDATION ----------------
const streamValidation = (id: string, name: string, body: unknown, want: number[], opts: { raw?: string } = {}) =>
  add(id, 'stream', name, want.join('|'), async () => {
    const u = await freshWithConv();
    const r = await stream(u, u.conversationId, body, opts);
    return { pass: is(r.status, ...want), observed: `${r.status} ${short(r.body)}`, body: r.body };
  });
streamValidation('V1', 'missing message', { voiceMode: true }, [400]);
streamValidation('V2', 'empty message', { message: '' }, [400]);
streamValidation('V3', 'whitespace-only message', { message: '   \n ' }, [400]);
streamValidation('V4', '10,001-char message', { message: 'a'.repeat(10_001) }, [400, 413]);
streamValidation('V5', 'message is a number', { message: 42 }, [400]);
streamValidation('V6', 'voiceMode is a string', { message: 'hi', voiceMode: 'yes' }, [400]);
streamValidation('V7', 'malformed JSON body', null, [400], { raw: '{"message": "hi"' });
streamValidation('V8', 'body over 10 KB', { message: 'x'.repeat(12_000) }, [413]);
add('V9', 'stream', 'conversation id not an ObjectId', '404', async () => {
  const u = await freshWithConv();
  const r = await stream(u, 'abc', { message: 'hi' });
  return { pass: r.status === 404, observed: `${r.status}`, body: r.body };
});
add('V10', 'stream', 'well-formed but unknown conversation id', '404', async () => {
  const u = await freshWithConv();
  const r = await stream(u, crypto.randomBytes(12).toString('hex'), { message: 'hi' });
  return { pass: r.status === 404, observed: `${r.status}`, body: r.body };
});
add('V11', 'stream', 'valid voice turn: headers, event order, no compression', '200 SSE thinking→speaking→token…→idle→done', async () => {
  const u = await freshWithConv();
  const r = await stream(u, u.conversationId, { message: 'hello nonce v11ok', voiceMode: true, extra: 1 });
  const order = r.events.filter((e) => e.type !== 'token').map((e) => e.state || e.type).join('>');
  const firstTokenIdx = r.events.findIndex((e) => e.type === 'token');
  const speakingIdx = r.events.findIndex((e) => e.state === 'speaking');
  return {
    pass:
      r.status === 200 &&
      !!r.contentType?.includes('text/event-stream') &&
      !r.contentEncoding &&
      order === 'thinking>speaking>idle>done' &&
      speakingIdx < firstTokenIdx &&
      r.reply.includes('v11ok'),
    observed: `${r.status} ${r.contentType} enc=${r.contentEncoding ?? 'none'} ${order} tokens=${r.events.filter((e) => e.type === 'token').length}`,
  };
});
add('V12', 'stream', 'max-length (10,000 char) message', '200', async () => {
  const u = await freshWithConv();
  const r = await stream(u, u.conversationId, { message: `nonce v12max ${'a'.repeat(9_980)}`, voiceMode: true });
  const log = await mockRequests('nonce=v12max');
  return { pass: r.status === 200 && !r.error, observed: `${r.status}, mock promptChars=${log[0]?.promptChars}` };
});

// ---------------- GREETING / DUPLICATES ----------------
add('G1', 'greeting', 'greet empty conversation, then greet again', '200 then 409', async () => {
  const u = await freshWithConv();
  const a = await stream(u, u.conversationId, {}, { greeting: true });
  const b = await stream(u, u.conversationId, {}, { greeting: true });
  return { pass: a.status === 200 && !!a.reply && b.status === 409, observed: `${a.status} (${a.reply.length} chars), ${b.status}`, body: b.body };
});
add('G2', 'greeting', '3 parallel greetings on one empty conversation', 'judgment: 1 persisted; LLM calls spent', async () => {
  const u = await freshWithConv();
  await mockReset();
  const r = await Promise.all([0, 1, 2].map(() => stream(u, u.conversationId, {}, { greeting: true })));
  const conv = await api(u, 'GET', `/api/conversations/${u.conversationId}`);
  const m = await mockStats();
  const llm = m.counters.gemini.requests + m.counters.openrouter.requests;
  const persisted = conv.json.data.conversation.messages.length;
  return {
    pass: persisted === 1,
    observed: `statuses ${r.map((x) => x.status).join(',')}; persisted ${persisted}; LLM calls ${llm}`,
    notes: llm > 1 ? `${llm} LLM calls for 1 stored greeting (double-fired effects / multiple tabs spend quota)` : undefined,
  };
});
add('D1', 'duplicate', 'same message twice in parallel on one conversation', 'both 200, 4 messages stored, no lost write', async () => {
  const u = await freshWithConv();
  const r = await Promise.all([0, 1].map(() => stream(u, u.conversationId, { message: 'same nonce d1dup', voiceMode: true })));
  const conv = await api(u, 'GET', `/api/conversations/${u.conversationId}`);
  const msgs = conv.json.data.conversation.messages;
  return {
    pass: r.every((x) => x.status === 200) && msgs.length === 4 && conv.json.data.conversation.messageCount === 4,
    observed: `statuses ${r.map((x) => x.status)}; stored ${msgs.length} (count ${conv.json.data.conversation.messageCount}); roles ${msgs.map((m: any) => m.role[0]).join('')}`,
  };
});

// ---------------- TTS ----------------
const ttsCase = (id: string, name: string, body: string | undefined, want: number[], check?: (r: any) => boolean) =>
  add(id, 'tts', name, want.join('|'), async () => {
    const u = fresh();
    const r = await raw(u, 'POST', '/api/tts', body, { 'Content-Type': 'application/json' });
    return {
      pass: is(r.status, ...want) && (!check || check(r)),
      observed: `${r.status} ${r.headers.get('content-type')} ${r.buf.length}B`,
      body: r.headers.get('content-type')?.includes('json') ? r.text : undefined,
    };
  });
ttsCase('T1', 'valid chunk', JSON.stringify({ text: 'Hello there nonce t1ok.' }), [200], (r) => r.headers.get('content-type') === 'audio/mpeg' && r.buf.includes('NONCE:t1ok;'));
ttsCase('T2', 'missing text', JSON.stringify({}), [400]);
ttsCase('T3', 'empty text', JSON.stringify({ text: '  ' }), [400]);
ttsCase('T4', '1,001 chars', JSON.stringify({ text: 'a'.repeat(1001) }), [400]);
ttsCase('T5', 'text is a number', JSON.stringify({ text: 5 }), [400]);
ttsCase('T6', 'emoji only', JSON.stringify({ text: '😀😀' }), [200], (r) => r.headers.get('content-type') === 'audio/wav');
ttsCase('T7', 'malformed JSON', '{"text":', [400]);
add('T8', 'tts', 'no auth', '401', async () => {
  const r = await raw(null, 'POST', '/api/tts', JSON.stringify({ text: 'hi' }), { 'Content-Type': 'application/json' });
  return { pass: r.status === 401, observed: `${r.status}`, body: r.text };
});
add('T9', 'tts', '/api/tts/health exposes no secrets', '200, no key/text', async () => {
  const r = await raw(null, 'GET', '/api/tts/health');
  return { pass: r.status === 200 && !/sk-mock|Bearer/.test(r.text), observed: `${r.status} ${short(r.text)}`, body: r.text };
});

// ---------------- METRICS ----------------
add('M1', 'metrics', 'valid voice report / free text rejected / no auth', '204, 400, 401', async () => {
  const u = fresh();
  const valid = {
    turnId: crypto.randomUUID(),
    path: 'browser',
    outcome: 'ok',
    startedAt: Date.now(),
    stages: { 'chat.send': 10 },
    meta: { engine: 'remote' },
    chunks: [{ seq: 0, chars: 20, status: 'ok' }],
  };
  const a = await api(u, 'POST', '/api/metrics/voice', valid);
  const b = await api(u, 'POST', '/api/metrics/voice', { ...valid, meta: { note: 'My secret diary says hi' } });
  const c = await raw(null, 'POST', '/api/metrics/voice', JSON.stringify(valid), { 'Content-Type': 'application/json' });
  return { pass: a.status === 204 && b.status === 400 && c.status === 401, observed: `${a.status}, ${b.status}, ${c.status}`, body: b.text };
});

// ---------------- PERSONAS / CONVERSATIONS ----------------
const idCase = (id: string, name: string, method: string, p: string, body?: unknown) =>
  add(id, 'ids', name, '404 (or 400)', async () => {
    const u = fresh();
    const r = await api(u, method, p, body);
    return {
      pass: is(r.status, 400, 404),
      observed: `${r.status} ${short(r.text)}`,
      body: r.text,
      finding: r.status === 500 ? 'C-12 confirmed: malformed id → 500' : undefined,
    };
  });
idCase('P1', 'GET /api/personas/abc', 'GET', '/api/personas/abc');
idCase('P2', 'PATCH /api/personas/abc', 'PATCH', '/api/personas/abc', { name: 'x' });
idCase('P3', 'DELETE /api/personas/abc', 'DELETE', '/api/personas/abc');
idCase('P4', 'POST /api/conversations {personaId:"abc"}', 'POST', '/api/conversations', { personaId: 'abc' });
idCase('P5', 'POST /api/conversations/persona/abc/open', 'POST', '/api/conversations/persona/abc/open', {});
add('P6', 'conversations', 'list query validation', '400,400,400 then 200', async () => {
  const u = fresh();
  const s = [];
  for (const q of ['limit=0', 'limit=1000', 'before=not-a-date', 'limit=5']) s.push((await api(u, 'GET', `/api/conversations?${q}`)).status);
  return { pass: s.join(',') === '400,400,400,200', observed: s.join(',') };
});
add('P7', 'conversations', 'create / rename validation / delete / read deleted', '201, 400, 400, 200, 200, 404', async () => {
  const u = fresh();
  const def = await api(u, 'GET', '/api/conversations/default');
  const c = await api(u, 'POST', '/api/conversations', { personaId: def.json.data.persona.id, title: 'mine' });
  const id = c.json?.data?.conversation?.id;
  const e1 = await api(u, 'PATCH', `/api/conversations/${id}`, { title: '' });
  const e2 = await api(u, 'PATCH', `/api/conversations/${id}`, { title: 'x'.repeat(101) });
  const ok = await api(u, 'PATCH', `/api/conversations/${id}`, { title: 'renamed' });
  const del = await api(u, 'DELETE', `/api/conversations/${id}`);
  const gone = await api(u, 'GET', `/api/conversations/${id}`);
  const s = [c.status, e1.status, e2.status, ok.status, del.status, gone.status];
  return { pass: s.join(',') === '201,400,400,200,200,404', observed: s.join(',') };
});
add('P8', 'personas', 'create persona disabled; archetypes public', '405, 200', async () => {
  const u = fresh();
  const a = await api(u, 'POST', '/api/personas', { name: 'x' });
  const b = await raw(null, 'GET', '/api/personas/archetypes');
  return { pass: a.status === 405 && b.status === 200, observed: `${a.status}, ${b.status}` };
});
add('H1', 'health', 'health + unknown route', '200, 404 JSON', async () => {
  const h = await raw(null, 'GET', '/api/health');
  const n = await raw(null, 'GET', '/api/nope');
  return { pass: h.status === 200 && n.status === 404 && n.text.includes('Route not found'), observed: `${h.status}, ${n.status}` };
});

// ---------------- CLIENT ABORT ----------------
add('X1', 'abort', 'client aborts chat stream during LLM wait (300 ms)', 'mock LLM request cancelled; user msg stored, no reply stored', async () => {
  const u = await freshWithConv();
  const r = await stream(u, u.conversationId, { message: 'abort nonce x1abort', voiceMode: true }, { abortAfterMs: 300 });
  await sleep(500);
  const log = await mockRequests('nonce=x1abort');
  const conv = await api(u, 'GET', `/api/conversations/${u.conversationId}`);
  const roles = conv.json.data.conversation.messages.map((m: any) => m.role[0]).join('');
  return {
    pass: r.aborted === true && log.length === 1 && log[0].outcome === 'cancelled' && roles === 'u',
    observed: `aborted=${r.aborted}; mock ${log.map((l: any) => `${l.outcome}@${l.cancelledAtMs ?? l.ms}ms`).join(',')}; stored ${roles}`,
  };
});
add('X2', 'abort', 'client aborts TTS request after 200 ms', 'mock Fish request cancelled', async () => {
  const u = fresh();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  await fetch(`${API}/api/tts`, {
    method: 'POST',
    headers: headers(u, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ text: 'A fairly long sentence so synthesis takes a while nonce x2abort.' }),
    signal: ac.signal,
  }).catch(() => null);
  await sleep(500);
  const log = await mockRequests('nonce=x2abort');
  return { pass: log.length === 1 && log[0].outcome === 'cancelled', observed: `mock ${log.map((l: any) => `${l.outcome}@${l.cancelledAtMs ?? l.ms}ms`).join(',')}` };
});
// ---------------- DOWNSTREAM FAULTS: LLM ----------------
const llmFault = (
  id: string,
  name: string,
  expected: string,
  setup: () => Promise<void>,
  judge: (r: Sse, log: any[]) => { pass: boolean; notes?: string; finding?: string },
  o: { voiceMode?: boolean; coolDownMs?: number; timeoutMs?: number } = {},
) =>
  add(id, 'llm-fault', name, expected, async () => {
    const u = await freshWithConv();
    const nonce = `${id.toLowerCase()}f${crypto.randomBytes(2).toString('hex')}`;
    await setup();
    const r = await stream(u, u.conversationId, { message: `fault nonce ${nonce}`, voiceMode: o.voiceMode ?? true }, { timeoutMs: o.timeoutMs });
    await sleep(300);
    const log = await mockRequests(`nonce=${nonce}`);
    await unforce();
    const j = judge(r, log);
    if (o.coolDownMs) await sleep(o.coolDownMs); // let in-process 429 cooldowns expire
    return {
      ...j,
      observed: `${r.status} in ${r.ms}ms, error=${r.error ?? 'none'}, reply ${r.reply.length} chars, heartbeats ${r.heartbeats}; upstream: ${log.map((l: any) => `${l.svc}/${l.model}:${l.fault ?? l.outcome}`).join(' → ')}`,
    };
  }, 6000);
llmFault('F1', 'voice: both Gemini voice models 429', 'falls back to OpenRouter, reply ok, 3 upstream calls',
  () => force('gemini', '429', 2),
  (r, log) => ({ pass: r.status === 200 && !r.error && r.reply.length > 0 && log.length === 3 }),
  { coolDownMs: 6000 });
llmFault('F2', 'voice: first model 500', 'next model at once, reply ok',
  () => force('gemini', '500', 1),
  (r, log) => ({ pass: !r.error && r.reply.length > 0 && log.length === 2 }));
llmFault('F3', 'voice: first model hangs', 'hedge starts 2nd model at ~2 s; hung call cancelled',
  () => force('gemini', 'hang', 1),
  (r, log) => ({ pass: !r.error && r.reply.length > 0 && log.length === 2 && log[0].outcome === 'cancelled' }));
llmFault('F4', 'voice: every model hangs', 'judgment: should fail fast; observe how long',
  async () => {
    await force('gemini', 'hang', 10);
    await force('openrouter', 'hang', 10);
  },
  (r, log) => ({
    pass: r.error !== undefined,
    finding: log.length <= 2 && r.ms > 25_000 ? `C-05 confirmed: only ${log.length} of 5 models tried; user waited ${Math.round(r.ms / 1000)} s for a timeout` : undefined,
  }),
  { timeoutMs: 45_000 });
llmFault('F5', 'voice: winning stream freezes after first chunk', 'judgment: partial reply then error',
  () => force('gemini', 'freeze', 1),
  (r) => ({ pass: r.error !== undefined, notes: `partial reply ${r.reply.length} chars shown, then ${r.error}; nothing persisted` }),
  { timeoutMs: 45_000 });
llmFault('F6', 'voice: stream disconnects mid-reply', 'error event, no crash',
  () => force('gemini', 'truncated', 1),
  (r) => ({ pass: r.status === 200 && r.error !== undefined }));
llmFault('F7', 'voice: malformed SSE frames', 'judgment: should error; empty reply means silence',
  () => force('gemini', 'malformed', 1),
  (r) => ({ pass: true, notes: r.reply.length === 0 && !r.error ? 'empty reply delivered as success (done, no tokens, no error): user hears nothing' : undefined }));
llmFault('F8', 'voice: empty completion', 'judgment: should error or retry',
  () => force('gemini', 'empty', 1),
  (r) => ({ pass: true, notes: r.reply.length === 0 && !r.error ? 'empty completion delivered as success: user hears nothing' : undefined }));
llmFault('F9', 'text: all 3 Gemini models 429 (×2 attempts)', 'OpenRouter answers; measure retry amplification + delay',
  () => force('gemini', '429', 6),
  (r, log) => ({ pass: !r.error && r.reply.length > 0, notes: `${log.length} upstream calls for 1 turn` }),
  { voiceMode: false, coolDownMs: 6000 });
llmFault('F10', 'text: every model 500', 'LLM_UNAVAILABLE after retries; measure amplification',
  async () => {
    await force('gemini', '500', 6);
    await force('openrouter', '500', 6);
  },
  (r, log) => ({ pass: r.error !== undefined, notes: `${log.length} upstream calls before giving up`, finding: log.length >= 10 ? `C-06: ${log.length} upstream calls for one failed text turn` : undefined }),
  { voiceMode: false });

// ---------------- DOWNSTREAM FAULTS: TTS ----------------
const providerFault = (
  id: string,
  svc: 'fish',
  fault: string,
  expected: string,
  judge: (r: Awaited<ReturnType<typeof raw>>, log: any[]) => { pass: boolean; notes?: string; finding?: string },
  timeoutMs = 30_000,
) =>
  add(id, 'tts-fault', `TTS upstream ${fault}`, expected, async () => {
    const nonce = `${id.toLowerCase()}p${crypto.randomBytes(2).toString('hex')}`;
    await force(svc, fault, 1);
    const r = await raw(fresh(), 'POST', '/api/tts', JSON.stringify({ text: `Fault test sentence nonce ${nonce}.` }), { 'Content-Type': 'application/json' }, timeoutMs);
    await sleep(500);
    const log = await mockRequests(`nonce=${nonce}`);
    await unforce();
    const j = judge(r, log);
    return {
      ...j,
      observed: `${r.aborted ? 'client gave up' : r.status} in ${r.ms}ms ${short(r.headers.get('content-type')?.includes('json') ? r.text : `${r.headers.get('content-type')} ${r.buf.length}B`)}; retry-after=${r.headers.get('retry-after')}; upstream ${log.map((l: any) => `${l.fault ?? l.outcome}@${l.cancelledAtMs ?? l.ms}ms`).join(',')}`,
      body: r.text,
    };
  }, 3000);
providerFault('TF1', 'fish', '429', '503 TTS_BUSY + Retry-After', (r) => ({ pass: r.status === 503 && r.headers.get('retry-after') === '1' }));
providerFault('TF2', 'fish', '500', '503 TTS_FAILED', (r) => ({ pass: r.status === 503 && r.text.includes('TTS_FAILED') }));
providerFault('TF3', 'fish', 'hang', '503 TTS_TIMEOUT at 20 s, upstream aborted', (r, log) => ({ pass: r.status === 503 && r.text.includes('TTS_TIMEOUT') && log[0]?.outcome === 'cancelled' }), 30_000);
providerFault('TF4', 'fish', 'empty', '503', (r) => ({ pass: r.status === 503 }));
providerFault('TF5', 'fish', 'malformed', 'judgment: should 503; 200 = junk passed to client', (r) => ({
  pass: true,
  finding: r.status === 200 ? 'non-audio upstream body returned to the client as audio/mpeg (no validation)' : undefined,
}));
providerFault('TF6', 'fish', 'truncated', '503', (r) => ({ pass: r.status === 503 }));

// ---------------- RUN ----------------
async function main() {
  const only = process.argv.includes('--only')
    ? process.argv[process.argv.indexOf('--only') + 1].split(',')
    : [];
  const results: CaseResult[] = [];
  const started = new Date().toISOString();
  for (const c of cases) {
    if (only.length && !only.includes(c.id)) continue;
    const before = unhandledInLog();
    const t0 = performance.now();
    let r: Awaited<ReturnType<CaseFn>>;
    try {
      r = await c.fn();
    } catch (e) {
      r = { pass: false, observed: `harness error: ${(e as Error).message}` };
    }
    const ms = Math.round(performance.now() - t0);
    const s = await settle(c.settleMs ?? 3000);
    const alive = (await raw(null, 'GET', '/api/health')).status === 200;
    const leakInBody = LEAK.test(r.body ?? '');
    const unhandled = unhandledInLog() - before;
    const res: CaseResult = {
      id: c.id,
      area: c.area,
      name: c.name,
      expected: c.expected,
      observed: r.observed,
      pass: r.pass && !leakInBody && !s.leaked && alive,
      ms,
      notes: [r.notes, !alive && 'SERVER DOWN', s.leaked && 'leaked in-flight work', leakInBody && 'stack/secret in body'].filter(Boolean).join('; ') || undefined,
      leakInBody,
      leakedWork: s.leaked,
      newUnhandledErrors: unhandled,
      finding: r.finding,
    };
    results.push(res);
    console.log(`${res.pass ? 'PASS' : 'FAIL'} ${c.id.padEnd(4)} ${c.name} — ${r.observed}${res.notes ? ` [${res.notes}]` : ''}${r.finding ? ` {${r.finding}}` : ''}`);
  }
  const file = save('phase4', `functional-${stamp()}`, {
    meta: { phase: 'phase4-functional', gitSha: gitSha(), command: process.argv.join(' '), mockProfile: 'normal (+forced faults)', seed: 42, startedAt: started },
    totals: { cases: results.length, passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, findings: results.filter((r) => r.finding).length },
    results,
  });
  console.log(`saved ${file}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
