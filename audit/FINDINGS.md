# Findings register

> **In short.** 17 findings are confirmed by saved test results. The ones that matter most at your expected 5–25 users:
> - the shared TTS queue drops sentences (F-001);
> - the Whisper fallback can be made to bill ~11 minutes per request (F-002);
> - the general rate limit is per IP, not per user (F-005).
>
> The rest are reliability and cost leaks that show up under faults or abuse, not at normal load.
> Severity: **P0** = data loss, breach or outage. **P1** = users noticeably affected, or money at risk, at expected load. **P2** = degrades under faults/stress or wastes quota. **P3** = hygiene.
> Severities are judgments. Evidence is measured.

| | |
|---|---|
| Last updated | 2026-10-25 |
| Branch / SHA | `audit/load-test` @ `3042275+dirty` |
| Owner | unassigned (single-maintainer project) |

| ID | Sev | Status | Title | Evidence (result → code) | Was |
|---|---|---|---|---|---|
| F-001 | P1 | mitigated 2026-12-13 (fair per-user queue; clean at 25 users with `TTS_CONCURRENCY=16`, pending Fish plan limit) | One process-wide TTS queue (4 running + 8 waiting) skips sentences from about 10 concurrent users | [phase3 smoke](results/phase3/smoke-2026-10-24T18-13-33.json), Phase 6 ladders → `server/src/config/index.ts:178-183`, `services/ttsService.ts:33` | C-18 |
| F-002 | P1 | open | Whisper fallback trusts the client's `X-Audio-Duration-Ms`: a 2 MB upload claiming 1 s (~11 min of Opus) is forwarded and billed | [phase4 S9](results/phase4/functional-2026-10-24T18-57-37.json) → `routes/transcriptions.ts:30-42`, `config/index.ts:125-129` | C-02 |
| F-003 | P2 | open | Whisper call has no timeout and isn't cancelled when the client leaves: a hung call stayed open 120 s+ (until Node's 300 s fetch default), and an abandoned upload is still transcribed and billed | phase4 SF3, X3 → `services/transcriptionService.ts:44`, `routes/transcriptions.ts:48-49` | C-03 |
| F-004 | P2 | open | Client disconnect during chat DB prep isn't seen: 18/36 early aborts ran a full LLM call for nobody (always, with long histories) | [phase5 c04](results/phase5/voice-2026-10-24T19-08-23.json) → `services/chatService.ts:88-149` vs `:179` | C-04 |
| F-005 | P1 (provisional) | fixed 2026-12-13 (`optionalAuth` runs before the limiter; `src/app.test.ts`) | Global `/api` limiter (10 req/10 s) is keyed by IP, not user: users behind one IP throttle each other, and one user rotating IPs is never limited | phase4 R2, R3 → `app.ts:79` before `requireAuth`; `middleware/auth.ts:55` | C-01 |
| F-006 | P2 | open | Conversation history is one ever-growing document: server overhead rises 14 → 76 ms (p50) from 0 → 10k messages, `GET /:id` returns 2.9 MB, and writes fail at Mongo's 16 MB cap (~57k messages, *estimate*) | phase5 history → `models/Conversation.ts:90`, `chatService.ts:88,136-152`, `routes/conversations.ts:147-175` | C-07 |
| F-007 | P2 | fixed 2026-12-13 (B6: per-model first-token deadline `LLM_VOICE_FIRST_TOKEN_MS`, next model raced) | Voice turn where every model hangs: only 2 of 5 models are ever tried and the user waits 30 s for "Reply timed out" | phase4 F4 → `services/llmService.ts:401-419` | C-05 |
| F-008 | P2 | open | Text-chat retry amplification: up to 12 upstream calls per failed turn, fixed 1 s/2 s backoff with no jitter | phase4 F9, F10 → `services/llmService.ts:228-267` | C-06 |
| F-009 | P2 | fixed 2026-12-13 (B6: empty completion = failure, next model tried) | Malformed or empty LLM completion is reported as success (`done`, no tokens, no error): in voice mode the user hears silence and nothing is retried | phase4 F7, F8 → `services/llmService.ts:487-541`, `chatService.ts:234-258` | new |
| F-010 | P2 | fixed 2026-12-13 (`/api/health/ready` 503 while DB down; 5s server selection) | `/api/health` returns 200 while Mongo is down, and real requests then hang 30 s+ with no error | [phase5 disruptive](results/phase5/disruptive-2026-10-24T19-10-23.json) → `app.ts:58-60` | C-09 |
| F-011 | P3 | fixed 2026-12-13 (bad JSON / CastError → 400; Whisper removed earlier) | Bad input becomes 500: malformed JSON (any route), malformed ids on `/api/personas/:id` and `POST /api/conversations`, malformed Whisper JSON | phase4 V7, T7, P1–P4, SF4 → `utils/errors.ts:32-107`, `routes/personas.ts:54-150`, `services/transcriptionService.ts:73` | C-12 |
| F-012 | P3 | open | Parallel `GET /conversations/default` for a new user creates 2–5 personas and 1–3 conversations | phase5 races → `services/personaService.ts:14-26`, `chatService.ts:474-495` | C-11 |
| F-013 | P3 | fixed 2026-12-13 (`utils/drain.ts`: 20s grace, then a `SERVER_RESTARTING` error event; new requests 503) | Deploy/restart cuts in-flight replies after 5 s with a raw socket error and no `error` event | phase5 disruptive → `server.ts:9-24` | C-17 |
| F-014 | P3 | fixed 2026-12-13 (`tokenVersion` bumped on logout; `requireAuth` checks user + version, 60s cache) | Tokens stay valid for 7 days after logout, and a token for a non-existent user is accepted | phase4 A6, A7 → `middleware/auth.ts:15-29`, `routes/auth.ts:139-146` | C-13 |
| F-015 | P3 | open | Parallel greetings (double-fired effects, two tabs) store 1 reply but spend one LLM call each | phase4 G2 → `services/chatService.ts:106-114,232-237` | new |
| F-016 | P3 | open | Non-audio 200 body from Fish is passed to the client as `audio/mpeg`; non-audio bytes are sent to Whisper unchecked | phase4 TF5, S11 → `services/fishAudioTts.ts:105`, `routes/transcriptions.ts:44` | new |
| F-017 | P3 | open | One 429 puts that model in a **process-wide** cooldown (≥5 s): every user's next turn skips it, so one noisy user shifts everyone to the fallback | phase4 F1 → `services/llmService.ts:82,340-345` | new |

Not reproduced or not applicable: cross-user data leaks (0 in all runs), SSE ordering/duplication/drop bugs (0 at 100 connections), IDOR (all blocked), lost writes in concurrent turns (0/20).

---

## F-001: TTS queue saturates within the expected 5–25 user range

- **Problem:** every TTS chunk for every user goes through one in-memory queue: `TTS_CONCURRENCY=4` running and `TTS_MAX_QUEUE=8` waiting. Each listener keeps 2 chunk requests in flight (`client/src/utils/tts.ts:52`). With about 6 listeners mid-reply, the queue is full and new chunks get `503 TTS_BUSY`. The client retries once after 1 s, then skips the chunk.
- **Evidence (measured):** the 10-user smoke run rejected 25/172 TTS requests, all logged as `TtsBusyError`. Active TTS requests peaked at exactly 12. Event-loop p99 was ~3 ms, so this is a configured limit, not a resource limit. Ladder results in [CAPACITY.md](CAPACITY.md).
- **Impact:** users hear gaps or missing sentences. It starts inside the expected real concurrency.
- **Root cause:** the queue was sized for in-process Kokoro, which really was CPU-bound. Fish is a remote call, and an in-flight request costs the server one socket.
- **Fix options:** (a) raise `TTS_CONCURRENCY` up to Fish's real per-account limit. Env only: ladder B measured healthy capacity going from 10 to 100 users with it. (b) Per-user fairness, so one reply can't take every slot. (c) On `TTS_BUSY`, have the client wait for a slot instead of skipping. Check Fish's actual concurrency/RPM for the account first (open question).
- **Reproduce:** `npx tsx tests/load/harness/load.ts --mode step --vus 10`, then read `ttsSkipRate`.

## F-002: Whisper bills on bytes, the server checks a client-claimed duration

- **Problem:** the 30 s cap is enforced on the `X-Audio-Duration-Ms` header, which the client controls. The real bound is `TRANSCRIPTION_MAX_BYTES` = 2 MiB, which holds about 11 minutes of 24 kbit/s Opus. Whisper bills per audio minute.
- **Evidence:** S9: 2,040,383 bytes claiming 1,000 ms → 200, and the full body reached the provider. S11: random non-audio bytes are forwarded too.
- **Impact (*estimate*):** at the route's 10 requests/min per user, one account could push ~110 billable minutes per minute (≈ US$0.66/min at whisper-1's US$0.006/min). Registration is open.
- **Fix:** derive the byte cap from the duration cap. 30 s of Opus is ~120 KB, so cap at ~256 KB, or parse the container duration server-side. Add a per-user daily minute budget. Sniff magic bytes.

## F-003: STT upstream has no deadline and no cancellation

- **Evidence:** SF3: Whisper hangs, the client gives up at 20 s, and the server keeps the upstream call open until the mock's 120 s cap ("hang-unreleased"); only undici's 300 s default would end it. X3: aborting the upload 200 ms in, the provider still completes the transcription (and bills it).
- **Root cause:** `req.on('aborted')` doesn't fire once the body has been read (it's also deprecated). There's no `AbortSignal.timeout`.
- **Fix:** `res.on('close', abort)` (as `routes/tts.ts:58` already does) plus `AbortSignal.any([client, AbortSignal.timeout(15_000)])`.

## F-004: Early disconnect still spends an LLM call

- **Evidence:** fresh conversation: every abort ≤ 3 ms after sending ran a full LLM call (5/5). 5,000-message conversation (~55 ms of prep): every early abort up to 40 ms did (13/13). Aborts after the listener attaches were cancelled correctly.
- **Fix:** attach `res.on('close')` (or check `req.socket.destroyed`/`res.destroyed`) **before** the DB work, and check `ac.signal.aborted` just before `streamChat`. That's a few lines in `handleChatStream`.

## F-005: Global limiter is per IP

- **Evidence:** R2: one user, 12 IPs, never limited. R3: user B's first request was a 429 because user A had used the shared IP's bucket.
- **Production impact (open question):** with `trust proxy = 1` behind Vercel's rewrite to Render, `req.ip` may be a Vercel egress address shared by many users. If so, **10 requests per 10 s across all users** on list/history/persona routes. Check `req.ip` in Render logs for two different users.
- **Fix:** move the global limiter after auth and key it on `userId` (falling back to IP for anonymous routes). Set `trust proxy` to the real hop count.

## F-006: Unbounded history document

- **Evidence:** phase5 history table: overhead 14 / 22 / 41 / 59 / 76 ms p50 at 0 / 500 / 2k / 5k / 10k messages. `GET /:id` returns 3 KB → 2.9 MB.
- **Fix:** move messages to their own collection (indexed by `conversationId, timestamp`). Read only the last 20 for the prompt, paginate `GET /:id`, and stop using `findOneAndUpdate(..., {new:true})` to return the whole array.

Shorter notes for F-007 to F-017 are in the table; fix sketches are in [DECISIONS.md](DECISIONS.md).
