// Phase 5 disruptive checks (they stop and restart local processes):
//   npx tsx tests/load/harness/disruptive.ts
//   C-17: SIGTERM while 5 chat streams are open → what clients receive, exit time.
//   C-09: MongoDB stopped → /api/health vs real routes; recovery after restart.
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { API, MOCK, ROOT, gitSha, headers, newUser, openConversation, save, sleep, stamp, type User } from './lib';

let seq = 3_000_000 + Math.floor(Math.random() * 1_000_000);
const serverPid = () => Number(execSync('pgrep -f dist/loadtest/entry.js').toString().trim().split('\n')[0]);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function startServer(metricsDir: string) {
  const log = fs.openSync(path.join(ROOT, 'tests/load/.data/logs/server.log'), 'a');
  spawn(path.join(ROOT, 'tests/load/run-server.sh'), [`VOICE_METRICS_DIR=${metricsDir}`], {
    detached: true,
    stdio: ['ignore', log, log],
  }).unref();
}
async function waitHealthy(maxMs = 15_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const ok = await fetch(`${API}/api/health`).then((r) => r.ok).catch(() => false);
    if (ok) return Date.now() - t0;
    await sleep(200);
  }
  return null;
}

async function openStream(u: User, t0: number) {
  const out = { events: [] as string[], ended: '', endAtMs: 0 };
  try {
    const res = await fetch(`${API}/api/conversations/${u.conversationId}/messages/stream`, {
      method: 'POST',
      headers: headers(u, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ message: 'shutdown test nonce shut1', voiceMode: true }),
    });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const f of dec.decode(value).split('\n\n')) {
        if (f.startsWith(':')) out.events.push('heartbeat');
        const line = f.split('\n').find((l) => l.startsWith('data:'));
        if (line) {
          const ev = JSON.parse(line.slice(5));
          out.events.push(ev.type === 'state' ? ev.state : ev.type === 'error' ? `error:${ev.message}` : ev.type);
        }
      }
    }
    out.ended = 'clean end of stream';
  } catch (e) {
    out.ended = `connection error: ${(e as Error).cause ? String((e as any).cause.code || (e as any).cause.message) : (e as Error).message}`;
  }
  out.endAtMs = Date.now() - t0;
  return out;
}

async function shutdownCheck(metricsDir: string) {
  const users: User[] = [];
  for (let i = 0; i < 5; i++) {
    const u = newUser(seq++);
    await openConversation(u);
    users.push(u);
  }
  // Every LLM call hangs, so the streams stay open (like a slow provider).
  await fetch(`${MOCK}/__mock/force?svc=gemini&fault=hang&count=20`, { method: 'POST' });
  const t0 = Date.now();
  const streams = users.map((u) => openStream(u, t0));
  await sleep(1000);
  const pid = serverPid();
  const sigAt = Date.now() - t0;
  process.kill(pid, 'SIGTERM');
  let exitAt: number | null = null;
  while (Date.now() - t0 < 20_000) {
    if (!alive(pid)) {
      exitAt = Date.now() - t0;
      break;
    }
    await sleep(50);
  }
  const clients = await Promise.all(streams);
  await fetch(`${MOCK}/__mock/force?svc=gemini&fault=none&count=0`, { method: 'POST' });
  startServer(metricsDir);
  const restartMs = await waitHealthy();
  return { sigtermAtMs: sigAt, processExitAtMs: exitAt, exitAfterSignalMs: exitAt && exitAt - sigAt, clients, restartMs };
}

async function mongoDownCheck() {
  const u = newUser(seq++);
  await openConversation(u);
  execSync(`${ROOT}/tests/load/mongo.sh stop`);
  const timed = async (fn: () => Promise<Response>) => {
    const t = Date.now();
    try {
      const r = await fn();
      return { status: r.status, ms: Date.now() - t, body: (await r.text()).slice(0, 160) };
    } catch (e) {
      return { status: 0, ms: Date.now() - t, body: (e as Error).message };
    }
  };
  const health = await timed(() => fetch(`${API}/api/health`));
  const list = await timed(() => fetch(`${API}/api/conversations`, { headers: headers(u), signal: AbortSignal.timeout(30_000) }));
  const chat = await timed(() =>
    fetch(`${API}/api/conversations/${u.conversationId}/messages/stream`, {
      method: 'POST',
      headers: headers(u, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ message: 'db down nonce dbdown', voiceMode: true }),
      signal: AbortSignal.timeout(30_000),
    }),
  );
  execSync(`${ROOT}/tests/load/mongo.sh start`);
  const t = Date.now();
  let recovered: number | null = null;
  while (Date.now() - t < 60_000) {
    const r = await fetch(`${API}/api/conversations`, { headers: headers({ ...u, ip: `10.250.${Math.floor(Math.random() * 250)}.1` }) }).catch(() => null);
    if (r?.status === 200) {
      recovered = Date.now() - t;
      break;
    }
    await sleep(500);
  }
  return { whileDown: { health, listConversations: list, chatStream: chat }, recoveredAfterRestartMs: recovered };
}

async function main() {
  const metricsDir = path.join(ROOT, 'audit/results/phase5/server-metrics');
  const result = {
    meta: { phase: 'phase5-disruptive', gitSha: gitSha(), command: process.argv.join(' '), startedAt: new Date().toISOString() },
    shutdown: await shutdownCheck(metricsDir),
    mongoDown: await mongoDownCheck(),
  };
  console.log(JSON.stringify(result, null, 1));
  console.log(`saved ${save('phase5', `disruptive-${stamp()}`, result)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
