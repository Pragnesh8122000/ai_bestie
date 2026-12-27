// Phase 5: voice pipeline & SSE correctness at low concurrency.
//   npx tsx tests/load/harness/voice.ts [--only baseline,sse,c04,history,races]
// (Shutdown and Mongo-down checks are run separately by voice-disruptive.ts.)
import crypto from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';
import {
  API,
  MOCK,
  gitSha,
  headers,
  mockReset,
  mockRequests,
  newUser,
  openConversation,
  providerTimings,
  save,
  serverStats,
  sleep,
  stamp,
  summary,
  voiceTurn,
  type User,
} from './lib';

const MONGO = 'mongodb://127.0.0.1:27027/ai-bestie-loadtest';
let seq = 2_000_000 + Math.floor(Math.random() * 1_000_000);
const fresh = () => newUser(seq++);
async function withConv() {
  const u = fresh();
  await openConversation(u);
  return u;
}
const force = (svc: string, fault: string, count = 1) =>
  fetch(`${MOCK}/__mock/force?svc=${svc}&fault=${fault}&count=${count}`, { method: 'POST' });

/** One chat stream; returns parsed events and timings. */
async function sse(u: User, message: string, o: { abortAfterMs?: number; abortOnFirstToken?: boolean } = {}) {
  const t0 = performance.now();
  const ac = new AbortController();
  if (o.abortAfterMs !== undefined) setTimeout(() => ac.abort(), o.abortAfterMs);
  const out = {
    status: 0,
    contentType: '' as string | null,
    contentEncoding: null as string | null,
    states: [] as string[],
    tokens: 0,
    reply: '',
    done: 0,
    errors: 0,
    dupTokens: 0,
    aborted: false,
    firstTokenMs: undefined as number | undefined,
    ms: 0,
  };
  try {
    const res = await fetch(`${API}/api/conversations/${u.conversationId}/messages/stream`, {
      method: 'POST',
      headers: headers(u, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ message, voiceMode: true }),
      signal: ac.signal,
    });
    out.status = res.status;
    out.contentType = res.headers.get('content-type');
    out.contentEncoding = res.headers.get('content-encoding');
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let last = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const frames = buf.split('\n\n');
      buf = frames.pop() || '';
      for (const f of frames) {
        const line = f.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        const ev = JSON.parse(line.slice(5));
        if (ev.type === 'state') out.states.push(ev.state);
        if (ev.type === 'done') out.done++;
        if (ev.type === 'error') out.errors++;
        if (ev.type === 'token') {
          if (out.firstTokenMs === undefined) out.firstTokenMs = performance.now() - t0;
          if (ev.content === last && ev.content.length > 8) out.dupTokens++;
          last = ev.content;
          out.tokens++;
          out.reply += ev.content;
          if (o.abortOnFirstToken) ac.abort();
        }
      }
    }
  } catch (e) {
    out.aborted = (e as Error).name === 'AbortError';
  }
  out.ms = Math.round(performance.now() - t0);
  return out;
}

async function settleServer(maxMs = 8000) {
  const t0 = Date.now();
  let s: any;
  while (Date.now() - t0 < maxMs) {
    s = await serverStats();
    const a = s.activeRequests;
    if (a.chatStream + a.tts + a.stt === 0) return { settledMs: Date.now() - t0, stats: s };
    await sleep(100);
  }
  return { settledMs: null, stats: s };
}

// ---------- 5a: per-stage baseline, 1 user ----------
async function baseline() {
  const since = Date.now();
  await mockReset();
  const u = await withConv();
  const turns = [];
  for (let i = 0; i < 40; i++) {
    turns.push(await voiceTurn(u, { serverStt: i % 2 === 0 }));
    await sleep(300);
  }
  const timings = await providerTimings(turns, since);
  const s = (k: keyof (typeof timings)[number], f = (_: any) => true) =>
    summary(timings.filter(f).map((t) => t[k] as number | undefined));
  return {
    turns: turns.length,
    ok: turns.filter((t) => t.ok).length,
    stages: {
      sttTotalMs: summary(turns.filter((t) => t.serverStt).map((t) => t.sttMs)),
      firstTokenMs: summary(turns.map((t) => t.firstTokenMs)),
      streamDoneMs: summary(turns.map((t) => t.doneMs)),
      ttsFirstRequestMs: summary(turns.map((t) => t.ttsFirstMs)),
      firstAudioBrowserSttMs: summary(turns.filter((t) => !t.serverStt).map((t) => t.firstAudioMs)),
      firstAudioServerSttMs: summary(turns.filter((t) => t.serverStt).map((t) => t.firstAudioMs)),
      playbackEndMs: summary(turns.map((t) => t.playbackEndMs)),
    },
    provider: {
      sttMs: s('sttProviderMs', (t) => t.serverStt),
      llmTtftMs: s('llmTtftProviderMs'),
      ttsFirstChunkMs: s('ttsProviderMs'),
      chunkerWaitMs: s('chunkerWaitMs'),
    },
    overhead: {
      sttMs: s('sttOverheadMs', (t) => t.serverStt),
      llmMs: s('llmOverheadMs'),
      ttsMs: s('ttsOverheadMs'),
      appTotalMs: s('appOverheadMs'),
    },
    timings,
    turnsRaw: turns,
  };
}

// ---------- 5b: SSE correctness + disconnect at N connections ----------
async function sseAt(n: number) {
  const users = [];
  for (let i = 0; i < n; i++) users.push(await withConv());
  await mockReset();
  const before = await serverStats();
  // Normal streams, all at once.
  const nonces = users.map(() => crypto.randomBytes(5).toString('hex'));
  const res = await Promise.all(users.map((u, i) => sse(u, `hello nonce ${nonces[i]}`)));
  await sleep(300);
  const log: any[] = await mockRequests('since=0');
  const replyChars = new Map(log.filter((e) => e.outcome === 'completed' && e.replyChars).map((e) => [e.nonce, e.replyChars]));
  const ok = res.filter(
    (r, i) =>
      r.status === 200 &&
      r.contentType?.includes('text/event-stream') &&
      !r.contentEncoding &&
      r.states.join('>') === 'thinking>speaking>idle' &&
      r.done === 1 &&
      r.errors === 0 &&
      r.reply.includes(nonces[i]) &&
      [...r.reply.matchAll(/nonce ([a-z0-9]+)/g)].every((m) => m[1] === nonces[i]) &&
      replyChars.get(nonces[i]) === r.reply.length,
  ).length;
  const settledNormal = await settleServer();

  // Disconnect right after the first token.
  await mockReset();
  const dnonces = users.map(() => crypto.randomBytes(5).toString('hex'));
  const dres = await Promise.all(users.map((u, i) => sse(u, `bye nonce ${dnonces[i]}`, { abortOnFirstToken: true })));
  await sleep(500);
  const dlog: any[] = await mockRequests('since=0');
  const llm = dlog.filter((e) => e.svc === 'gemini' || e.svc === 'openrouter');
  const settled = await settleServer();
  await sleep(2000);
  const after = await serverStats();
  return {
    connections: n,
    normal: {
      ok,
      failed: n - ok,
      firstTokenMs: summary(res.map((r) => r.firstTokenMs)),
      totalMs: summary(res.map((r) => r.ms)),
      dupTokens: res.reduce((a, r) => a + r.dupTokens, 0),
      contentType: res[0]?.contentType,
      contentEncoding: res[0]?.contentEncoding ?? 'none',
      serverSettledMs: settledNormal.settledMs,
    },
    disconnect: {
      clientsAborted: dres.filter((r) => r.aborted).length,
      upstreamCancelled: llm.filter((e) => e.outcome === 'cancelled').length,
      upstreamCompleted: llm.filter((e) => e.outcome === 'completed').length,
      cancelledAtMs: summary(llm.map((e) => e.cancelledAtMs)),
      serverSettledMs: settled.settledMs,
    },
    handles: { before: before.handles, after: after.handles },
    rssMB: { before: Math.round(before.memory.rss / 1048576), after: Math.round(after.memory.rss / 1048576) },
  };
}

// ---------- seeding helpers ----------
async function seedHistory(db: any, convId: string, n: number) {
  const now = Date.now();
  const messages = Array.from({ length: n }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `seeded message ${i} `.padEnd(200, 'x'),
    timestamp: new Date(now - (n - i) * 1000),
    tokenCount: 0,
  }));
  await db.collection('conversations').updateOne(
    { _id: new ObjectId(convId) },
    { $push: { messages: { $each: messages } }, $set: { messageCount: n } },
  );
}

// ---------- 5c: C-04 disconnect during DB prep ----------
async function c04(db: any) {
  const out: any[] = [];
  for (const history of [0, 5000]) {
    for (const abortAt of [1, 3, 5, 10, 20, 40]) {
      // Fresh user per condition (chat limiter: 20/min/user).
      const u = await withConv();
      if (history) await seedHistory(db, u.conversationId!, history);
      const pn = crypto.randomBytes(4).toString('hex');
      const probe = await sse(u, `probe nonce ${pn}`);
      const pl: any[] = await mockRequests(`nonce=${pn}`);
      const prepMs = Math.round((probe.firstTokenMs ?? 0) - (pl.find((e) => e.outcome === 'completed')?.ttftMs ?? 0));
      for (let k = 0; k < 3; k++) {
        const nonce = crypto.randomBytes(5).toString('hex');
        const t = Date.now();
        const r = await sse(u, `early nonce ${nonce}`, { abortAfterMs: abortAt });
        await sleep(2500); // a normal LLM call finishes in ~1.5 s
        const log: any[] = await mockRequests(`nonce=${nonce}`);
        const llm = log.filter((e) => e.svc === 'gemini' || e.svc === 'openrouter');
        out.push({
          history,
          abortAtMs: abortAt,
          serverOverheadMs: prepMs,
          clientAborted: r.aborted,
          llmCalls: llm.length,
          llmOutcome: llm.map((e) => e.outcome).join(','),
          llmStartedAfterAbortMs: llm[0] ? llm[0].start - (t + abortAt) : null,
          // Spent quota for a reply nobody received.
          wasted: llm.some((e) => e.outcome === 'completed'),
        });
      }
    }
  }
  const rows = out.filter((r) => r.abortAtMs !== undefined);
  return {
    rows,
    summary: {
      attempts: rows.length,
      llmCallsAfterClientLeft: rows.filter((r) => r.llmCalls > 0).length,
      wastedCompletedCalls: rows.filter((r) => r.wasted).length,
      cancelledCalls: rows.filter((r) => r.llmOutcome.includes('cancelled')).length,
    },
  };
}

// ---------- 5d: C-07 history size ----------
async function history(db: any) {
  const rows = [];
  for (const n of [0, 500, 2000, 5000, 10000]) {
    const u = await withConv();
    if (n) await seedHistory(db, u.conversationId!, n);
    const doc = await db.collection('conversations').aggregate([
      { $match: { _id: new ObjectId(u.conversationId!) } },
      { $project: { size: { $bsonSize: '$$ROOT' } } },
    ]).toArray();
    const firstToken: number[] = [];
    const overhead: number[] = [];
    for (let i = 0; i < 8; i++) {
      const nonce = crypto.randomBytes(4).toString('hex');
      const r = await sse(u, `hist nonce ${nonce}`);
      const log: any[] = await mockRequests(`nonce=${nonce}`);
      const ttft = log.find((e) => e.outcome === 'completed')?.ttftMs;
      firstToken.push(r.firstTokenMs ?? NaN);
      if (ttft !== undefined && r.firstTokenMs !== undefined) overhead.push(r.firstTokenMs - ttft);
      await sleep(200);
    }
    const g0 = performance.now();
    const get = await fetch(`${API}/api/conversations/${u.conversationId}`, { headers: headers(u) });
    const body = await get.arrayBuffer();
    rows.push({
      messages: n,
      docBytes: doc[0]?.size,
      firstTokenMs: summary(firstToken),
      serverOverheadMs: summary(overhead), // send → first token minus injected LLM TTFT
      getConversationMs: Math.round(performance.now() - g0),
      getConversationBytes: body.byteLength,
      status: get.status,
    });
  }
  return rows;
}

// ---------- 5e: races ----------
async function races(db: any) {
  // Two parallel turns on one conversation, different nonces, 20 trials.
  let crossed = 0;
  let lost = 0;
  for (let i = 0; i < 20; i++) {
    const u = await withConv();
    const [na, nb] = [crypto.randomBytes(4).toString('hex'), crypto.randomBytes(4).toString('hex')];
    const [a, b] = await Promise.all([sse(u, `one nonce ${na}`), sse(u, `two nonce ${nb}`)]);
    if (!a.reply.includes(na) || !b.reply.includes(nb) || a.reply.includes(nb) || b.reply.includes(na)) crossed++;
    const conv = await db.collection('conversations').findOne({ _id: new ObjectId(u.conversationId!) });
    if (conv.messages.length !== 4 || conv.messageCount !== 4) lost++;
  }

  // New turn while the previous reply is streaming: client aborts A, sends B.
  const u = await withConv();
  const na = crypto.randomBytes(4).toString('hex');
  const nb = crypto.randomBytes(4).toString('hex');
  const pa = sse(u, `first nonce ${na}`, { abortAfterMs: 600 });
  await sleep(650);
  const b = await sse(u, `second nonce ${nb}`);
  const a = await pa;
  await sleep(1500);
  const la: any[] = await mockRequests(`nonce=${na}`);
  const conv = await db.collection('conversations').findOne({ _id: new ObjectId(u.conversationId!) });
  const supersede = {
    aAborted: a.aborted,
    aUpstream: la.map((e) => e.outcome).join(','),
    bOk: b.reply.includes(nb),
    storedRoles: conv.messages.map((m: any) => m.role[0]).join(''),
    staleReplyStored: conv.messages.some((m: any) => m.role === 'assistant' && m.content.includes(na)),
  };

  // C-11: 5 parallel GET /default for a brand-new user.
  const dupRuns = [];
  for (let i = 0; i < 5; i++) {
    const nu = fresh();
    await Promise.all(Array.from({ length: 5 }, () => fetch(`${API}/api/conversations/default`, { headers: headers(nu) })));
    const uid = new ObjectId(nu.id);
    dupRuns.push({
      personas: await db.collection('personas').countDocuments({ userId: uid }),
      conversations: await db.collection('conversations').countDocuments({ userId: uid }),
    });
  }
  return { parallelSameConversation: { trials: 20, crossed, lostWrites: lost }, supersede, ensureDefaultRace: dupRuns };
}

async function main() {
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',') : [];
  const want = (k: string) => !only.length || only.includes(k);
  const mongo = new MongoClient(MONGO);
  await mongo.connect();
  const db = mongo.db();
  const result: any = {
    meta: { phase: 'phase5-voice-sse', gitSha: gitSha(), command: process.argv.join(' '), mockProfile: 'normal', seed: 42, startedAt: new Date().toISOString() },
  };
  if (want('baseline')) {
    console.log('5a baseline…');
    result.baseline = await baseline();
    console.log(JSON.stringify({ stages: result.baseline.stages, overhead: result.baseline.overhead }, null, 1));
  }
  if (want('sse')) {
    result.sse = [];
    for (const n of [1, 10, 50, 100]) {
      console.log(`5b SSE at ${n}…`);
      const r = await sseAt(n);
      result.sse.push(r);
      console.log(JSON.stringify(r));
      await sleep(11_000); // global limiter window
    }
  }
  if (want('c04')) {
    console.log('5c C-04…');
    result.c04 = await c04(db);
    console.log(JSON.stringify(result.c04.summary));
  }
  if (want('history')) {
    console.log('5d history…');
    result.history = await history(db);
    console.log(JSON.stringify(result.history));
  }
  if (want('races')) {
    console.log('5e races…');
    result.races = await races(db);
    console.log(JSON.stringify(result.races));
  }
  await mongo.close();
  console.log(`saved ${save('phase5', `voice-${stamp()}`, result)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
