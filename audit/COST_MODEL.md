# Cost & quota model

> **In short.** A normal voice turn costs **1 LLM request** (~850–1,400 input tokens, ~40 output tokens), **~2.7 Fish TTS requests** (~183 characters) and, only for Brave/unsupported browsers, **1 Whisper request**.
> Fish needs about 3× as many requests per turn as the LLM. Faults multiply LLM requests by up to 3 (voice) or 12 (text).
> Your free-tier limits weren't provided, so "which tier runs out first" is worked as a formula with UNKNOWN inputs. Plug in your dashboard numbers.
> Labels: **measured** (from your real logs or saved runs), **estimate** (derived), **UNKNOWN** (needs your dashboard).

| | |
|---|---|
| Date | 2026-10-25 |
| Sources | real logs `server/logs/voice-metrics-2026-10-0{1,2}.jsonl` (14 chat turns, 11 TTS turns); mock request log (prompt sizes); [phase 4](results/phase4/functional-2026-10-24T18-57-37.json) (amplification); [ladder A](results/phase6/A-default-2026-10-24T19-13-49/) (turn rate) |

## Per voice turn

| Provider | Unit | Per turn | Label | Notes |
|---|---|---|---|---|
| LLM (Gemini → OpenRouter) | requests | 1.00 at `normal` | measured (ladder A) | +1 if the first model has no token by 2 s (hedge), ×3 on a double 429, up to ×12 in text mode on total failure (phase 4) |
| | input tokens | ~850 (first turn) → ~1,400 (full 20-message window) | estimate | system prompt ≈ 3,340 chars (measured: 3,381 chars with one short user message); history from real averages: user 56 chars, reply 165 chars; ÷4 chars per token |
| | output tokens | ~40 avg, capped at 220 | measured chars (165 avg) ÷ 4 | `VOICE_MODE_MAX_TOKENS = 220` |
| Greeting (once per new conversation) | requests | +1 LLM, +~1 TTS | measured code path | 3 parallel greetings = 3 LLM calls (F-015) |
| Fish Audio TTS | requests | 2.7 | measured (11 real turns) | mock replies were longer: 4.4/turn in load runs |
| | characters | 183 | measured | Fish usually bills by characters/bytes (check your plan) |
| | retries | +1 per chunk on 503 + `Retry-After` | measured client behaviour | rejected chunks never reach Fish (queue-full happens before the call) |
| OpenAI Whisper (fallback only) | requests | 0 (browser STT) or 1 | measured routing | only Brave/unsupported browsers |
| | audio minutes | ~0.07 (≈ 4 s utterance) | estimate (no real fallback samples) | **abuse case: ~11 min per request** (F-002) |
| MongoDB | operations | 5 (findOne, findById, title update, push user msg, push reply) | measured code path | each read/return loads the whole conversation document (F-006) |

## Volume table (normal operation, estimates)

Assumes the real-shaped averages above, 20% of turns on the Whisper fallback at 4 s, and one new conversation per 20 turns.

| Turns | LLM requests | LLM input tokens | LLM output tokens | Fish requests | Fish characters | Whisper requests / minutes | Whisper cost (at US$0.006/min, verify current price) |
|---|---|---|---|---|---|---|---|
| 100 | 105 | ~125k | ~4k | ~275 | ~18k | 20 / 1.3 | ~US$0.01 |
| 1,000 | 1,050 | ~1.25M | ~42k | ~2,750 | ~185k | 200 / 13 | ~US$0.08 |
| 10,000 | 10,500 | ~12.5M | ~420k | ~27,500 | ~1.85M | 2,000 / 133 | ~US$0.80 |

## Which free tier runs out first

Measured demand rate: **2.9 turns per minute per concurrent user** (ladder A).

| Provider | Demand per concurrent user | Your limit | Users at the limit |
|---|---|---|---|
| Gemini (voice model, per minute) | ~2.9 RPM | **UNKNOWN** RPM | RPM ÷ 2.9 |
| Gemini (per day) | ~2.9 × active minutes | **UNKNOWN** RPD | RPD ÷ (2.9 × minutes of use per day) |
| Fish Audio | ~8 RPM (2.7 × 2.9) | **UNKNOWN** RPM / concurrency / monthly characters | RPM ÷ 8 |
| OpenRouter (only during Gemini trouble) | up to the Gemini demand | **UNKNOWN** | — |
| Whisper | cost-bound, not rate-bound | paid | see F-002 for the abuse ceiling |

**Judgment:** Fish needs ~3× more requests than the LLM, so if both free tiers have similar per-minute caps, **Fish runs out first**. If Fish's limit is generous, Gemini's per-model RPM does. The app's own TTS queue (10 users) may be hit before either. Fill in the UNKNOWNs to settle it.

## Where quota is wasted today (measured)

| Leak | Size | Finding |
|---|---|---|
| Early client disconnect still runs the LLM | 18/36 early aborts in phase 5 (every one, with long histories) | F-004 |
| Abandoned STT upload still transcribed | 1/1 in phase 4 | F-003 |
| Parallel greetings | N calls for 1 stored greeting | F-015 |
| Text-mode retries | up to 12 calls per failed turn | F-008 |
| Empty completion delivered as success | full call spent, user hears nothing | F-009 |
