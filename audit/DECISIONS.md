# Decision guide

> **In short.** **Fix first:** the TTS queue size (an env change, after checking Fish's limit), the Whisper byte cap, and three small cancellation/timeout gaps. These are hours of work, not days, and cover the problems you'd hit at 5–25 users.
> **Don't** scale out to more servers yet: one process used 5.5% of a core at 25 users, and the in-memory limits would break across instances.
> The biggest open questions are your **Fish Audio and Gemini free-tier limits** and **how production resolves client IPs**. Each one decides a priority below.
> Effort is a rough *estimate* for one developer who knows the code. "Gain" cites the measured evidence.

| | |
|---|---|
| Date | 2026-10-25 |
| Based on | [FINDINGS.md](FINDINGS.md), [CAPACITY.md](CAPACITY.md), [COST_MODEL.md](COST_MODEL.md), [BASELINE.md](BASELINE.md) |

## 1. Fix now / next / later

| # | When | Fix | Finding | Effort | Expected gain (evidence) |
|---|---|---|---|---|---|
| 1 | **Now** | Check Fish's concurrency/RPM for your account, then raise `TTS_CONCURRENCY` (and `TTS_MAX_QUEUE`) to match. Env only. | F-001 | 15 min + verify | **Measured:** healthy capacity 10 → 100 users (ladder B: 0% errors, first-audio p95 3.6 s at 100), as long as Fish itself allows that concurrency (56 requests in flight at 100 users). |
| 2 | **Now** | Whisper: cap bytes to match 30 s (~256 KB for Opus) or read the real duration server-side; add a per-user daily minute budget | F-002 | 1 h | Closes ~11 billable min per request (phase 4 S9) |
| 3 | **Now** | Chat: attach `res.on('close')` before the DB work and check `signal.aborted` before `streamChat` | F-004 | 30 min | Stops wasted LLM calls on early disconnect (18/36 in phase 5) |
| 4 | **Now** | Whisper: `res.on('close')` + `AbortSignal.timeout(~15 s)` | F-003 | 30 min | No more hung/abandoned billed calls (phase 4 SF3, X3) |
| 5 | **Now** | Return 400/404 for malformed JSON and ids (handle `entity.parse.failed` + `CastError` in `globalErrorHandler`, validate `:id`) | F-011 | 30 min | 7 unhandled 500s → correct 4xx (phase 4) |
| 6 | Next | Move the global limiter after auth, keyed by `userId`; set `trust proxy` to the real hop count | F-005 | 1 h | Users stop sharing a 10/10 s bucket (phase 4 R2/R3). Verify production IPs first. |
| 7 | Next | Treat an empty LLM completion as a failure: try the next model, else send an `error` event | F-009 | 1 h | No more silent voice replies (phase 4 F7/F8) |
| 8 | Next | Hedge: per-attempt first-token deadline (e.g. 6 s), and allow a 3rd candidate when both in-flight are stalled | F-007 | 2 h | All-hang case ends in ~6–8 s instead of 30 s (phase 4 F4) |
| 9 | Next | `/api/health` pings Mongo; set Mongoose `serverSelectionTimeoutMS`/`bufferTimeoutMS` to ~5 s so requests fail fast | F-010 | 1 h | Uptime checks see outages; users get an error in 5 s, not 30 s+ (phase 5) |
| 10 | Next | Unique index `{userId, archetype}` + upsert; dedupe existing data | F-012 | 1–2 h | No duplicate personas/conversations (phase 5: up to 5 per user) |
| 11 | Next | Jitter + an overall time/attempt budget for text-chat retries | F-008 | 1 h | ≤4 calls per failed turn instead of 12 |
| 12 | Later | Messages in their own collection; prompt reads only the last 20; paginate `GET /:id` | F-006 | 1–2 days | Flat per-turn cost; no 16 MB ceiling (phase 5: 14 → 76 ms, 2.9 MB GET at 10k messages) |
| 13 | Later | Graceful drain: on SIGTERM stop accepting, send an `error` event ("restarting, try again"), wait for short streams | F-013 | 2 h | Deploys stop silently killing replies (phase 5) |
| 14 | Later | Token revocation (`tokenVersion` on the user) + user-exists check in `requireAuth` (or cache it) | F-014 | 2 h | Logout actually logs out |
| 15 | Later | Validate audio magic bytes both ways (Fish → client, client → Whisper) | F-016 | 1 h | No junk audio or junk billing |

## 2. Scaling triggers

| Signal (where to see it) | Threshold | What breaks | Do first |
|---|---|---|---|
| Simultaneous voice users (count of active `chat.turn` + `tts.synth` turnIds per minute in logs) | **> 8** on the current config | TTS chunks skipped (F-001) | Fix #1 |
| `tts.synth` lines with `errorCategory: TtsBusyError` | any sustained occurrence | sentences missing | Fix #1, then per-user fairness |
| Fish 429s (`upstreamStatus: 429` in `tts.synth`) | > 1% of chunks | Fish plan limit reached | Upgrade the Fish plan, or lower `TTS_CONCURRENCY` to the plan limit + add client wait-for-slot |
| `chat.turn` `failedAttempts > 0` or `llmAttempts > 1` | > 5% of turns | Gemini free tier saturating; hedging doubles calls | Look up the RPM; consider a paid tier or another free model in `GEMINI_VOICE_MODELS` |
| `chat.turn` `errorCode: LLM_BUSY` | any | users see "AI providers are busy" | same as above |
| RSS on Render | > 350 MB | 512 MB instance OOM | profile first; at 25 users locally it was 155 MB |
| Conversation `messageCount` | > 2,000 (≈ +40 ms per turn); > 20,000 | slower turns; 16 MB document limit near ~57k | Fix #12 |
| You want a 2nd instance | — | rate limits ×N, 429 cooldowns not shared, TTS queue per instance | Redis-backed limiter + shared cooldown first (and fixes #1 and #6) |

## 3. Provider decisions

| Provider | When the free tier stops being enough | What upgrading/switching changes | Measure before deciding |
|---|---|---|---|
| **Fish Audio** | When concurrent listeners × ~0.5–1 in-flight request exceeds the account's concurrency, or ~8 RPM per user exceeds its RPM | More parallel synthesis means fewer dropped sentences. Streaming synthesis (if your plan offers it) would cut first-audio by up to the ~1.7 s synthesis time (*judgment*). | Account concurrency/RPM; `tts.synth` `inferMs` p95; 429 rate |
| **Gemini** | When ~2.9 RPM per concurrent user × users approaches the per-model RPM, or daily use hits RPD | Paid tier gives higher RPM and steadier time-to-first-token (older Flash showed 3.4–18.8 s on free). Switching models changes latency more than cost here. | Per-model RPM/RPD in AI Studio; `chat.turn` `llmTtftMs` p95 and `failedAttempts` |
| **OpenRouter** | Only matters when Gemini fails; free `:free` models have their own caps | A paid key removes the free caps but then bills | How often `provider: openrouter` appears in `chat.turn` |
| **OpenAI Whisper** | It's never free. Cost is the only issue. | Fix F-002 before anything else. If Brave usage is high, a cheaper STT provider or a browser-side model could replace it. | Count of `stt.transcribe` per day and their `audioMs` |

## 4. Architecture options

| Option | Pros | Cons | Effort | Evidence for it |
|---|---|---|---|---|
| Per-user fair TTS queue (round-robin across users, ≤2 slots each) | One long reply can't starve others; graceful under burst | Small code change in `ttsQueue.ts` | 0.5 day | F-001: queue full at 12/12 at 25 users |
| Client waits for a slot instead of skipping on `TTS_BUSY` | Never drops sentences; trades gaps for delay | Longer pauses under load | 2 h | ladder A: 57% of chunks skipped at 25 users |
| Stream TTS audio (Fish streaming → chunked response → client) | First audio sooner by most of the ~1.7 s synthesis | Client playback changes; depends on Fish API | 1–2 days | TTS is the largest provider stage after the LLM (phase 5) |
| Messages collection + pagination | Flat turn cost; no 16 MB cap | Migration | 1–2 days | F-006 |
| Cache greeting/TTS for repeated short phrases | Saves a few calls | Greetings are generated, so the hit rate is low | 0.5 day | *Judgment*: low value now |
| Move work off the main thread / worker pool | — | Not needed: CPU 5.5% at 25 users | — | ladder A: no CPU pressure |
| Horizontal scaling (2+ instances) | Redundancy | Needs Redis for limiters/cooldowns/queue; not needed for load | 1–2 days | ladder A: one core at 5.5% |

## 5. Open questions

| Question | Why it matters | How to find out |
|---|---|---|
| Fish Audio concurrency / RPM / monthly characters on your plan | Sets the right `TTS_CONCURRENCY` (fix #1) and when to upgrade | Fish dashboard / plan page |
| Gemini free-tier RPM/RPD for `gemini-3.5-flash-lite` and `gemini-flash-lite-latest` | Probably the real user ceiling | AI Studio → usage/limits |
| What `req.ip` production sees for two different users | Whether F-005 is a real outage risk | Temporarily log `req.ip` + `X-Forwarded-For` on `/api/health` in production, from two networks |
| How often real users hit the Whisper fallback, and clip lengths | Real STT cost and timing (no samples yet) | `npm run voice-report -w server` on production logs (`stt.transcribe`) |
| Render RSS and CPU under the same load | Local macOS numbers may not transfer | Render metrics during a small real session |
| Spike to 100 users and idle recovery | Both runs were invalidated by the laptop sleeping | Re-run on AC power with the lid open: `load.ts --mode spike --low 10 --high 100` then `--mode recovery` |
