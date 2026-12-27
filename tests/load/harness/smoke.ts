// Phase 3 safety gate (re-run at the start of every load session):
//   npx tsx tests/load/harness/smoke.ts [--vus 10] [--sec 60]
// 1) one full voice turn (chat SSE + TTS; STT is browser-only since Whisper was removed), 2) N-user smoke run.
// Fails (exit 1) unless the outbound guard counter is 0, no non-mock key ever
// reached a mock, and mock request counts match what the harness sent.
import {
  mockReset,
  newUser,
  openConversation,
  save,
  serverStats,
  mockStats,
  stamp,
  voiceTurn,
} from './lib';
import { runLoad, summarize } from './runner';

const arg = (n: string, d: number) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};

async function main() {
  const checks: Record<string, boolean> = {};

  // 1. Single voice turn
  await mockReset();
  const u = newUser(900_000);
  await openConversation(u);
  const single = await voiceTurn(u);
  const singleMock = await mockStats();
  const c1 = singleMock.counters;
  checks['single turn ok'] = single.ok;
  checks['single: no STT requests (browser STT only)'] = c1.openai.requests === 0;
  checks['single: mock LLM requests >= 1'] = c1.gemini.requests + c1.openrouter.requests >= 1;
  checks['single: mock TTS requests = harness TTS requests'] =
    c1.fish.requests === Object.values(single.ttsStatus).reduce((a, b) => a + b, 0);

  // 2. N-user smoke
  const vus = arg('vus', 10);
  const sec = arg('sec', 60);
  const run = await runLoad({ label: `smoke-${vus}vu-${sec}s`, vus, rampSec: 5, holdSec: sec - 5 });
  const sum = summarize(run);
  const harnessStt = run.turns.filter((t) => t.serverStt).length;
  const harnessTts = sum.tts.requests;
  const server = await serverStats();

  checks['outbound guard counter = 0'] = server.blockedOutbound === 0;
  checks['no non-mock key reached a mock'] =
    sum.mock.nonMockKeySeen === 0 && singleMock.counters.nonMockKeySeen === 0;
  checks['no auth rejections at mocks'] = sum.mock.authRejected === 0;
  checks['no STT requests (browser STT only)'] = sum.mock.sttRequests === 0 && harnessStt === 0;
  checks['mock TTS requests = harness TTS 200s (+ errors that reached Fish)'] =
    sum.mock.ttsRequests === (sum.tts.byStatus['200'] ?? 0) && harnessTts > 0;
  checks['mock LLM requests >= turns'] =
    sum.mock.llmRequests >= run.turns.length && run.turns.length > 0;
  checks['no cross-session nonce'] = sum.crossSessionLeaks === 0;

  const passed = Object.values(checks).every(Boolean);
  const file = save('phase3', `smoke-${stamp()}`, {
    meta: { ...run.meta, phase: 'phase3-safety-gate' },
    passed,
    checks,
    single,
    singleMockCounters: c1,
    summary: sum,
    serverStatsAfter: server,
    setupErrors: run.setupErrors,
    turns: run.turns,
    samples: run.samples,
  });
  console.log(
    JSON.stringify(
      {
        passed,
        checks,
        summary: { turns: sum.turns, errorRate: sum.errorRate, stages: sum.stages },
      },
      null,
      2,
    ),
  );
  console.log(`saved ${file}`);
  process.exit(passed ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
