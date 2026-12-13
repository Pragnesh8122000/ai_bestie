# Audit working state

> **In short.** Phases 0–6 are done. All report files exist and are filled in. Two Phase 6 runs (B spike to 100, idle recovery) are **INVALID** because the laptop slept (lid closed, on battery); re-run them on AC power with the lid open.
> Phase 7 is skipped (mocks only). Phase 8 (code-level audit) hasn't been run.
> Re-read this file first after a context reset. [RUNBOOK.md](RUNBOOK.md) restarts the stack.

| | |
|---|---|
| Last updated | 2026-10-24 |
| Branch / SHA | `audit/load-test` @ `3042275` (created from `origin/main`; local `main` was 9 commits behind) |
| Machine | Apple M5 MacBook Air (fanless, so long runs may thermal-throttle), 10 cores, 16 GB, Node v24.18.0, `ulimit -n` 1048576 |
| User answers | **Mocks only, no Mode 2** (Phase 7 skipped). Expected real concurrency **5–25 users**. Gate 1 approved 2026-10-24: Phase 1 plan, reading `server/logs` for calibration, **30 min soak**. |

## Phase status

| Phase | Status | Output |
|---|---|---|
| 0 Discover | **done** | `ARCHITECTURE.md`, `API_INVENTORY.md` |
| 1 Test-mode wiring | **done** | `phases/phase1-wiring.md`, `results/phase1/guard-refusals.json` |
| 2 Mocks | **done** (normal profile calibrated from `server/logs`) | `phases/phase2-mocks.md` |
| 3 Safety gate | **done, PASSED** (re-run at the start of each session) | `phases/phase3-safety.md`, `results/phase3/smoke-2026-10-24T18-13-33.json` |
| 4 Functional/negative | **done** (85 cases, 9 defects) | `phases/phase4-functional.md` |
| 5 Voice + SSE correctness | **done** | `phases/phase5-voice-sse.md` |
| 6 Load/stress/spike/soak | **done**: ladder A, spike A, burst, unstable, degraded, 30 min soak, ladder B. B spike + recovery INVALID (laptop slept) | `phases/phase6-load.md` |
| 7 Real-provider baseline | **skipped** (user chose mocks only) | — |
| 8 Code audit | not run (code observations so far are in FINDINGS) | — |

## Candidate findings (from code reading, NOT yet verified)

IDs are `C-xx` until a test confirms them. Confirmed ones move to `FINDINGS.md` as `F-xxx`. Severity is a provisional judgment.

| ID | Sev | What | Evidence | How it will be verified |
|---|---|---|---|---|
| C-01 | P1 | The global `/api` limiter (10/10 s) is keyed by **IP, not user**: it runs before `requireAuth`, so `req.userId` is always unset. If production behind Vercel→Render resolves `req.ip` to a shared proxy address, all users share one 10/10 s bucket. | `app.ts:79`, `middleware/auth.ts:55-60`, `trust proxy 1` `app.ts:25` | Phase 4: same user, two XFFs → separate buckets. Production IP resolution needs a Render log check (open question). |
| C-02 | P1 | STT cost: `X-Audio-Duration-Ms` is client-asserted, and 2 MiB of Opus audio is several minutes, billed per minute by OpenAI. | `routes/transcriptions.ts:30-42`, `config/index.ts:125-129` | Phase 4: send a long fixture with a fake 1 s header to the mock and record the bytes and duration the mock receives. |
| C-03 | P2 | No timeout on the Whisper upstream fetch. A hung provider holds the request until the client gives up. | `transcriptionService.ts:44-49` | Phase 4/5 with the mock `hang` fault. |
| C-04 | P2 | A client disconnect during chat DB prep isn't observed (`close` listener attached after 4 awaits), so the LLM request still runs and the quota is still spent. | `chatService.ts:88-149` vs `:179` | Phase 5: abort right after sending, then check whether the mock still records an LLM request. |
| C-05 | P3 | Voice hedge: if two candidates hang before headers, no third is launched; only the 30 s chat deadline ends the turn. | `llmService.ts:401-419` | Phase 5 with `hang` fault. |
| C-06 | P2 | Text-chat retry amplification: up to 6 models × 2 attempts, fixed 1 s/2 s backoff, no jitter. | `llmService.ts:228-267,298-328` | Phase 6 fault profiles: mock requests ÷ logical turns. |
| C-07 | P2 | Unbounded embedded `messages` array (history is permanent). Each turn loads the full doc twice, and `GET /:id` returns all messages. Latency and memory grow with history, up to Mongo's 16 MB document cap. | `chatService.ts:88,136-149`, `conversations.ts:147-175`, `models/Conversation.ts:90` | Phase 5/6: seed conversations with 0/500/5,000 messages and compare prep time. |
| C-08 | P2 | Horizontal scaling breaks limits: rate limiters, LLM cooldowns and TTS queue are per process. | `middleware/auth.ts`, `llmService.ts:82`, `ttsService.ts:33` | Judgment (single-instance test can't show it). |
| C-09 | P3 | `/api/health` doesn't check Mongo. | `app.ts:58-60` | Phase 4: stop mongod and check health. |
| C-10 | P3 | bcryptjs cost 12 runs on the main thread, so login/register CPU stalls the event loop. | `models/User.ts:101-102` | Phase 6 side test: event-loop lag during a login burst. |
| C-11 | P3 | `ensureDefaultPersona` / `ensureDefaultConversation` find-then-create race creates duplicates. | `personaService.ts:14-26`, `chatService.ts:474-495` | Phase 5 race test: N parallel `GET /default` for a fresh user. |
| C-12 | P3 | Non-ObjectId ids in `/api/personas/:id` and `POST /api/conversations {personaId}` likely cause a CastError → 500. | `routes/personas.ts:54-150`, `conversations.ts:101-108` | Phase 4 malformed-ID cases. |
| C-13 | P3 | 7-day JWT with no revocation; logout only clears the cookie. | `utils/jwt.ts`, `routes/auth.ts:139-146` | Phase 4: reuse the token after logout. |
| C-14 | P3 | Upstream SSE parser splits frames on `\n\n` only (no CRLF). | `llmService.ts:506` | Phase 2 mock option `crlf`. |
| C-15 | — | Harness safety (not a production bug): config auto-loads the real `.env` for any unset variable. | `config/index.ts:8-9` | Phase 1 design handles it. |
| C-16 | P3 | TTS audio is fully buffered (Fish → server → client), which adds full-synthesis time to time-to-first-audio. | `fishAudioTts.ts:105`, `routes/tts.ts:76` | Phase 5 stage timing. |
| C-17 | P3 | Shutdown cuts in-flight SSE after 5 s with no final event. | `server.ts:9-24` | Phase 5: SIGTERM during a stream. |
| C-18 → **F-001** | P1 | **Confirmed 2026-10-24 (14.5% TTS 503 at 10 users).** TTS capacity: one process-wide queue (4 running + 8 waiting). At prefetch depth 2 per listener, about 6 people speaking at once fill it, and the 7th starts getting 503 skips. | `config/index.ts:178-183`, `client/src/utils/tts.ts:52` | Phase 6: TTS 503 rate vs concurrency. |

## Phase 1 as built

See `phases/phase1-wiring.md`. It matches the approved plan, with one addition: a test-only stats port also reports the Mongo pool and active requests by route. The preflight is split into `server/src/loadtest/preflight.ts` so it runs before config loads.

## Next steps

1. Re-run the two invalid runs **on AC power with the lid open** (`caffeinate -s` doesn't prevent sleep on battery or with the lid closed): restart the API with `TTS_CONCURRENCY=64 TTS_MAX_QUEUE=64`, then `load.ts --mode spike --low 10 --high 100`, then `--mode recovery --minutes 5`.
2. Optional: Phase 8 (dedicated code-level audit), and a 2 h soak to confirm RSS levels off.
3. The user to supply Fish/Gemini free-tier limits and the production `req.ip` check (open questions in DECISIONS.md).

Notes for whoever resumes:
- Run the harness with `npx tsx` (it imports the client `SpeechChunker`).
- The server log is at `tests/load/.data/logs/server.log`.
- Always restart the API after `npm run build -w server`.
- Check `pmset -g log` for sleep during any long run.
