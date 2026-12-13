# AI Bestie: engineering audit & local load test

> **In short.** AI Bestie's own code is fast and correct under load: it adds only **26 ms (p50) to a voice turn**, streamed 100 simultaneous SSE replies without a single error, and never leaked one user's reply to another.
> Its capacity is capped by **configuration, not hardware**: one shared TTS queue drops sentences from about **10 concurrent users** (79% of turns affected at 25), while the server idles at 5.5% CPU.
> With only that queue raised through an env var, the same server stayed **healthy at 100 users** (the test ceiling): first-audio p95 3.6 s, 0 errors, 13% of one core.
> Free-tier provider limits weren't available, so whether Gemini or Fish runs out before that is modelled, not measured.
> The most urgent non-capacity issue is cost: the Whisper fallback can be made to bill ~11 minutes per request.
> No provider quota was spent: every load test ran against local mocks, and the outbound guard counted **0** external calls.

| | |
|---|---|
| Date | 2026-10-24 → 2026-10-25 |
| Branch / SHA | `audit/load-test` @ `3042275` (= `origin/main`) + uncommitted test-mode wiring (app logic unchanged) |
| Machine | Apple M5 MacBook Air (fanless), 10 cores, 16 GB RAM, macOS (Darwin 27.0.0), Node v24.18.0, `ulimit -n` 1048576 |
| Mock profiles | `normal` (calibrated), `unstable`, `degraded`; seed 42 |
| Produced by | Claude Code (Phases 0–6). **Phase 7 skipped** (user chose mocks only). **Phase 8 (full code-level audit) not yet run**; code observations here come from Phases 0–6. |
| Status of this file | Phase 6 complete except two runs invalidated by laptop sleep (B spike, recovery); they're marked INVALID and need a re-run |

---

## 1. Executive summary

AI Bestie is a React SPA plus one Express process. Voice turns use browser speech recognition, an SSE-streamed LLM reply (Gemini, then OpenRouter) and per-sentence Fish Audio TTS. With providers mocked at realistic, log-calibrated latencies, the server's work is a rounding error: 26 ms p50 / 36 ms p95 on the path to first audio, out of ~2.7 s. SSE behaved perfectly at 100 simultaneous streams, cancellation works on the main paths, and IDOR, auth-token forgery and cross-user leaks were all blocked.

The ceiling is the in-process TTS queue (4 running + 8 waiting for the whole server). At 10 users it is already marginal under bursty arrivals; at 25 it skips 57% of audio chunks. Raising it is an env change once Fish's real limit is known.

The rest are cost and reliability leaks:
- the Whisper fallback trusts a client-claimed duration;
- STT has no timeout or cancellation;
- early disconnects still run the LLM;
- empty LLM replies count as success;
- health checks ignore the database;
- the general rate limit is per IP.

Most are under an hour each to fix.

**Scores** (judgments, /10):

| Area | Score | Why |
|---|---|---|
| Architecture | 6 | Simple and fit for purpose. Conversation history is one ever-growing document, and all limits live in process memory. |
| Reliability | 5 | Good cancellation and fallback on chat/TTS. STT never times out, empty replies "succeed", health lies when the DB is down, deploys cut replies. |
| Performance | 8 | 26 ms of app overhead per turn; 5.5% CPU at 25 users; latency is all provider time. |
| Scalability | 5 | A configured queue caps voice quality at ~10 users. Raised, one process handled 100 at 13% CPU. In-memory state blocks a second instance. |
| Voice UX | 5 | First audio ~2.7 s p50 for one user (provider-bound); missing sentences above ~10 users; 30 s silent wait when every model hangs. |
| Security | 6 | Auth, IDOR and input validation are solid. Whisper cost abuse, IP-keyed limiter, no token revocation. |
| Observability | 7 | Per-turn JSONL with one `turnId` across browser, STT, chat and TTS is excellent. No dependency health, metrics endpoint or alerting. |

## 2. Architecture

Full detail: [ARCHITECTURE.md](ARCHITECTURE.md) (Mermaid sequence diagram of a voice turn, outbound dependency table) and [API_INVENTORY.md](API_INVENTORY.md) (28 endpoints).

| Outbound service | How called | Metered | Mocked by |
|---|---|---|---|
| Gemini (OpenAI-compatible) | `fetch` SSE, `llmService.ts` | yes | `:4011` via new `GEMINI_BASE_URL` |
| OpenRouter | same | yes | `:4012` via new `OPENROUTER_BASE_URL` |
| OpenAI Whisper | `fetch` multipart, `transcriptionService.ts` | yes (paid) | `:4013` via new `OPENAI_BASE_URL` |
| Fish Audio | `fetch`, `fishAudioTts.ts` | yes | `:4014` via existing `FISH_API_BASE_URL` |
| MongoDB | Mongoose | yes if Atlas | local `mongod` `:27027` |
| Google ID-token verification | `google-auth-library` | no | not exercised (local JWTs) |

## 3. Test environment

- **Server:** production build (`tsc` → `node dist/loadtest/entry.js`), `NODE_ENV=loadtest`, started under `env -i` with only `tests/load/.env.loadtest` (fake `sk-mock-` keys); config skips `.env` when `LOAD_TEST=1`. See [phases/phase1-wiring.md](phases/phase1-wiring.md).
- **Mocks:** one Node process; seeded log-normal latency; `normal` calibrated from your real logs (LLM time to first token median 1.2 s, TTS 400 ms + 25 ms/char); fault injection; abort detection; per-turn nonces. See [phases/phase2-mocks.md](phases/phase2-mocks.md).
- **Harness:** Node 24 via `tsx`, reusing the real client `SpeechChunker`; 2 TTS requests in flight; simulated playback; log-normal think time (median 5 s). 20% of turns use the Whisper fallback.
- **Open-file limit:** 1,048,576.
- **Generator headroom:** never exceeded. Generator CPU p95 ≤ 3.6%, mocks ≤ 1%, host ≤ 18.5% (ladder A), so results measure the app, not the laptop.

## 4. Provider safety

| Check | Result | Source |
|---|---|---|
| External calls attempted during all mock testing (guard counter) | **0** (every load run) | `blockedOutbound` in every result file |
| Non-mock keys seen by any mock | **0** | `nonMockKeySeen` |
| Guard refusals tested | 9/9 refused, plus a production-mode refusal | [results/phase1/guard-refusals.json](results/phase1/guard-refusals.json) |
| Real provider requests made by this audit | **0** | Phase 7 not run |

No result is marked INVALID.

## 5. API coverage

28 endpoints inventoried; 85 functional/negative cases across all of them; 76 behaved correctly and 9 exposed defects (F-003, F-011). Details: [phases/phase4-functional.md](phases/phase4-functional.md), [results/phase4/functional-2026-10-24T18-57-37.json](results/phase4/functional-2026-10-24T18-57-37.json).

## 6. Voice pipeline (1 user, 40 turns, measured)

| Stage | Total p50 / p95 | Provider (mock-injected) p50 | App overhead p50 / p95 |
|---|---|---|---|
| Server STT (fallback) | 539 / 1072 ms | 528 ms | 10 / 12 ms |
| Send → first LLM token | 1291 / 1730 ms | 1276 ms | 14 / 16 ms |
| First TTS chunk | 1004 / 2333 ms | 995 ms | 9 / 10 ms |
| **Turn start → first audio** | **2659 / 4194 ms** (browser STT) | — | **26 / 36 ms total** |

Source: [results/phase5/voice-2026-10-24T19-08-23.json](results/phase5/voice-2026-10-24T19-08-23.json). Overhead is exact: each turn is joined to the mock's own record of its injected delay.

## 7. SSE

| Connections | Correct streams | First token p95 | Upstream cancelled on disconnect | Server idle again |
|---|---|---|---|---|
| 1 / 10 / 50 / 100 | 1 / 10 / 50 / 100 | 0.83 / 1.42 / 1.61 / 1.60 s | 1 / 10 / 50 / 100 | ≤ 3 ms |

No duplicates, drops, reordering or cross-user nonces. Heartbeat every 15 s on long waits. Leaks: none in requests or timers; idle keep-alive sockets remain after bursts; whether they're released over time is unverified (the recovery run was invalidated by laptop sleep). Gaps: early disconnect (F-004), shutdown (F-013). `Last-Event-ID` reconnect: NOT APPLICABLE.

## 8. Load results

**Ladder A, default config** ([results/phase6/A-default-2026-10-24T19-13-49/](results/phase6/A-default-2026-10-24T19-13-49/)):

| Users | Turns/min | HTTP req/s | First audio p50 / p95 / p99 | User-visible errors | TTS chunks skipped | API CPU p95 | RSS max | Event-loop p99 (worst) |
|---|---|---|---|---|---|---|---|---|
| 1 | 3.0 | 1.3 | 2.5 / 3.3 / 3.3 s | 0% | 0% | 1.2% | 105 MB | 2 ms |
| 5 | 14.2 | 2.4 | 2.4 / 3.9 / 4.1 s | 0% | 0% | 2.5% | 110 MB | 4 ms |
| 10 | 29.2 | 3.7 | 2.6 / 5.2 / 7.2 s | 0% | 0% | 3.2% | 111 MB | 2 ms |
| 25 | 82.4 | 13.2 | 5.9 / 8.9 / 10.0 s | **79.3%** | **56.9%** | 5.5% | 155 MB | 5 ms |

| Users | STT p95 | App overhead p95 | First token p95 | First TTS request p95 | First audio p95 |
|---|---|---|---|---|---|
| 1 | 0.37 s | 26 ms | 1.57 s | 1.85 s | 3.28 s |
| 5 | 1.32 s | 32 ms | 1.57 s | 2.17 s | 3.88 s |
| 10 | 1.63 s | 2.06 s (TTS queue wait) | 1.57 s | 3.53 s | 5.22 s |
| 25 | 1.59 s | 5.62 s (TTS queue wait) | 1.68 s | 5.95 s | 8.93 s |

**Spike and burst** (default config):

| Run | Phase | Turns | First audio p95 | User-visible errors |
|---|---|---|---|---|
| Spike 10 → 25 → 10 | 10 users (first minute) | 37 | 4.8 s | 13.5% |
| | 25 users | 103 | 8.4 s | 82.5% |
| | back to 10 | 34 | 6.5 s | 5.9% |
| Burst: 10 users start within 1 s | — | 38 | 5.9 s | 10.5% |

The chat itself never failed (0% turn errors in every run). All degradation is skipped TTS chunks.

**Fault profiles at 10 users** (default config):

| Profile | Turns | Failed turns | User-visible errors | First audio p95 | Amplification (LLM / TTS / STT) |
|---|---|---|---|---|---|
| `normal` (ladder A) | 91 | 0% | 0% | 5.2 s | 1.00 / 1.00 / 1.00 |
| `unstable` (2% 429, 1% 500, 1% hang) | 86 | 0% | 8.1% | 4.7 s | 1.05 / 1.01 / 1.00 |
| `degraded` (10% at 5×, 5% mixed faults) | 75 | 5.3% | 34.7% | 13.2 s | 1.05 / 0.92 / 1.00 |

Backoff and failover keep amplification at ~1.05×; no retry storm. Failures under `degraded` are streams cut after the first token (never retried) and an empty completion reported as success (F-009). The 13 s p95 comes from Fish hangs waiting out the 20 s TTS timeout.

**Soak** (6 users = 60% of the highest healthy step, 30 min, default config): 561 turns, 0 errors, 0 skipped chunks, first-audio p95 3.7 s. Used heap was flat (34 → 36 MB); RSS 109 → 120 MB from allocator/heap-total growth ([chart](charts/soak-memory-over-time.svg)). No leak found; a longer soak would confirm RSS levels off.

**Ladder B: TTS queue raised by env only** (`TTS_CONCURRENCY=64`, `TTS_MAX_QUEUE=64`; [results](results/phase6/B-ttsq64-2026-10-24T20-10-41/)). Healthy at every step up to the 100-user ceiling:

| Users | Turns/min | HTTP req/s | First audio p50 / p95 / p99 | User-visible errors | API CPU p95 | RSS max | Event-loop p99 (worst) | TTS in flight (max) |
|---|---|---|---|---|---|---|---|---|
| 1 | 3.0 | 1.3 | 2.5 / 3.3 / 3.3 s | 0% | 1.3% | 138 MB | 3 ms | 2 |
| 5 | 15.3 | 2.5 | 2.3 / 3.6 / 3.9 s | 0% | 2.6% | 117 MB | 3 ms | 7 |
| 10 | 30.0 | 3.8 | 2.5 / 3.6 / 5.6 s | 0% | 3.6% | 120 MB | 2 ms | 14 |
| 25 | 72.5 | 7.8 | 2.4 / 3.6 / 4.6 s | 0% | 5.0% | 170 MB | 3 ms | 18 |
| 50 | 146.5 | 14.7 | 2.3 / 3.4 / 4.3 s | 0% | 7.5% | 229 MB | 3 ms | 27 |
| 100 | 286.9 | 28.0 | 2.4 / 3.6 / 4.3 s | 0% | 13.1% | 242 MB | 5 ms | 56 |

App overhead p95 stayed at 24–33 ms at every step.

**INVALID runs:** the B spike (10 → 100 → 10) and the 5-minute recovery run. The laptop went into clamshell sleep (lid closed, on battery) at 02:02:18 local for 595 s mid-spike (`pmset -g log`), so those runs measured sleep, not the app. Each folder has an `INVALID.txt`. Re-run both with the lid open on AC power. Every other run finished before the sleep and is valid.

**Charts** ([charts/](charts/)):
- [first audio p95 vs users](charts/e2e-first-audio-p95-vs-users.svg): flat to 10, then a cliff;
- [user-visible errors vs users](charts/user-visible-errors-vs-users.svg): zero, then 79% at 25;
- [API CPU vs users](charts/server-cpu-vs-users.svg): never above 6%, so the CPU isn't the limit;
- [turns/min vs users](charts/throughput-vs-users.svg): linear, so the server keeps up with demand;
- [event-loop delay vs users](charts/event-loop-lag-vs-users.svg): ≤ 5 ms throughout.

## 9. Application capacity on this machine

**Default config: healthy at ≤ 10 users with smooth arrivals (degraded at 10 with bursty arrivals); breaking point 25 users for voice quality; first bottleneck the TTS queue (F-001). With the queue raised by env: healthy at 100 users (upper limit not tested).** CPU, memory, event loop and the Mongo pool were all far from limits. Recovery: after the 10→25→10 spike, the error rate fell back from 82.5% to 5.9% within the next minute. The idle recovery run is INVALID (laptop slept) and needs a re-run. This is application capacity with mocked providers on a laptop. It is **not** provider capacity and not Render capacity. Full detail: [CAPACITY.md](CAPACITY.md).

## 10. Provider capacity model

| Provider | Measured latency (your real logs) | Free-tier limit | Requests per voice turn | Concurrent users at the limit | Bottleneck? |
|---|---|---|---|---|---|
| Gemini Flash-Lite (voice) | first token p50 1.22 s | UNKNOWN | 1.0 (+1 greeting per conversation) | RPM ÷ 2.9 | likely (judgment) |
| Fish Audio | 1.68 s per chunk p50 | UNKNOWN | ~2.7 | RPM ÷ 8 | likely first (judgment) |
| OpenRouter | not measured | UNKNOWN | 0 normally | — | only on Gemini failure |
| OpenAI Whisper | not measured | paid | 1 per fallback turn | cost-bound (F-002) | cost |

The app itself saturates at ~10 users. If either provider allows fewer than ~29 LLM RPM or ~80 TTS RPM, the provider limit comes first. See [CAPACITY.md](CAPACITY.md) and [COST_MODEL.md](COST_MODEL.md).

## 11. Real-provider baseline

Not run (user chose mocks only). 0 real requests, 0 tokens, 0 characters, 0 audio seconds used. The `normal` profile was calibrated from existing production-shaped logs instead.

## 12. Findings

17 confirmed findings: 3 × P1, 7 × P2, 7 × P3, no P0. Register with evidence and reproduction: [FINDINGS.md](FINDINGS.md). Write-ups for the P1s: [F-001](findings/F-001-tts-queue-saturation.md), [F-002](findings/F-002-whisper-duration-trust.md), [F-005](findings/F-005-global-limiter-per-ip.md).

| ID | Sev | Problem | Fix | Effort |
|---|---|---|---|---|
| F-001 | P1 | TTS queue drops sentences from ~10 users | raise `TTS_CONCURRENCY` to Fish's limit; per-user fairness | 15 min / 0.5 day |
| F-002 | P1 | Whisper bills ~11 min per request on a claimed 1 s | byte cap to match 30 s; real duration check; daily budget | 1 h |
| F-005 | P1* | Global limiter per IP, not user (*production impact unverified) | key on user after auth; correct `trust proxy` | 1 h |
| F-003 | P2 | STT: no timeout, no cancel | `res.on('close')` + `AbortSignal.timeout` | 30 min |
| F-004 | P2 | Early disconnect still runs the LLM | listen for close before DB work | 30 min |
| F-006 | P2 | History document grows forever | messages collection + pagination | 1–2 days |
| F-007 | P2 | All-hang voice turn waits 30 s, tries 2 of 5 models | per-attempt deadline; allow a 3rd candidate | 2 h |
| F-008 | P2 | 12 upstream calls per failed text turn, no jitter | jitter + attempt/time budget | 1 h |
| F-009 | P2 | Empty LLM reply = success (silence) | treat as failure, try next model | 1 h |
| F-010 | P2 | Health OK while DB down; requests hang 30 s+ | DB ping; short Mongoose timeouts | 1 h |
| F-011–F-017 | P3 | 500s on bad input; duplicate personas; deploys cut replies; tokens survive logout; parallel greetings; unchecked audio; process-wide 429 cooldown | see register | 30 min – 2 h each |

## 13. Top 10 improvements (impact ÷ effort, judgment)

1. Raise `TTS_CONCURRENCY`/`TTS_MAX_QUEUE` to Fish's real limit (F-001): minutes. Ladder B measured the gain: from healthy at 10 users to healthy at 100.
2. Whisper byte cap + daily minute budget (F-002): 1 h, closes the only real money risk.
3. Attach the chat close listener before DB work (F-004): 30 min, stops wasted LLM calls.
4. STT close listener + timeout (F-003): 30 min.
5. 4xx for malformed JSON/ids (F-011): 30 min, removes all 7 unhandled 500s.
6. Per-user general limiter (F-005): 1 h, after confirming production IPs.
7. Empty completion → next model / error (F-009): 1 h, no silent voice turns.
8. Health check pings Mongo + short Mongoose timeouts (F-010): 1 h.
9. Per-user fair TTS queue or client wait-for-slot (F-001 follow-up): 0.5 day, graceful under bursts.
10. Per-attempt first-token deadline in the hedge (F-007): 2 h, a 30 s worst case becomes ~6–8 s.

Ranked with effort and scaling triggers in [DECISIONS.md](DECISIONS.md).

## 14. Production readiness

| Area | Verdict | Basis |
|---|---|---|
| Authentication | PASS | Forged/expired/`alg:none`/wrong-secret tokens rejected on REST + SSE (phase 4) |
| Authorization | PASS | IDOR blocked on conversations and personas (phase 4) |
| Validation | PARTIAL | Field validation good; malformed JSON/ids → 500 (F-011) |
| Rate limiting | PARTIAL | Per-user chat/TTS/STT limits correct; general limiter per IP (F-005) |
| SSE | PASS | 100/100 correct, cancellation works (phase 5); shutdown gap (F-013) |
| STT integration | FAIL | No timeout, no cancel, client-claimed duration (F-002, F-003) |
| LLM integration | PARTIAL | Fallback + hedging work; empty reply = success (F-009); all-hang 30 s (F-007) |
| TTS integration | PARTIAL | Timeout/abort/429 handling correct; queue capacity (F-001) |
| Retries | PARTIAL | Bounded, with process-wide cooldowns; no jitter, ×12 amplification in text mode (F-008) |
| Timeouts | PARTIAL | Chat 30 s, TTS 20 s; STT none (F-003) |
| Cancellation | PARTIAL | Chat/TTS yes; STT no; early chat disconnect no (F-003, F-004) |
| Circuit breaking | PARTIAL | Per-model 429 cooldown acts as a crude breaker (F-017); none for 5xx/hangs |
| Database | PARTIAL | Atomic writes, no lost updates; unbounded document (F-006); find-or-create races (F-012) |
| Cache | NOT APPLICABLE | none used |
| Memory | PASS | 30 min soak: used heap flat, RSS +11 MB; 155 MB peak at 25 users |
| CPU | PASS | 5.5% of a core at 25 users |
| Logging | PASS | Structured, content-free JSONL per stage |
| Metrics | PARTIAL | Rich per-turn logs, no live metrics endpoint/dashboards |
| Tracing | PARTIAL | One `turnId` across stages; no distributed tracing |
| Graceful shutdown | FAIL | Streams cut with a socket error after 5 s (F-013) |
| Health checks | FAIL | Ignores Mongo (F-010) |
| Horizontal scaling | FAIL | Limiters, cooldowns and TTS queue are per process |
| Security | PARTIAL | See F-002, F-005, F-014, F-016 |
