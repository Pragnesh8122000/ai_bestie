# F-001: process-wide TTS queue drops sentences from ~10 concurrent users

> **In short.** All TTS requests share one in-memory queue: 4 running, 8 waiting. When it's full, chunks get `503 TTS_BUSY` and the client skips them after one retry, so users hear missing sentences.
> With smooth arrivals this starts just above 10 users. With bursty arrivals it starts **at** 10 (10–14% of turns affected). At 25 users, 79% of turns are affected.
> The server is idle while this happens (5.5% CPU). The fix is configuration plus a check of your Fish Audio plan limit.

| | |
|---|---|
| Severity | P1 (users noticeably affected inside the expected 5–25 range). Severity is a judgment. |
| Status | open |
| Date | 2026-10-25, SHA `3042275+dirty` |
| Code | `server/src/config/index.ts:178-183` (`TTS_CONCURRENCY` 4, `TTS_MAX_QUEUE` 8), `server/src/services/ttsService.ts:33` (one queue per process), `server/src/services/ttsQueue.ts:126-136` (reject when full), `client/src/utils/tts.ts:52` (2 requests in flight per listener), `client/src/utils/tts.ts:440-452` (one retry, then skip) |

## Evidence (all measured, mock providers, calibrated `normal` profile)

| Run | Users / arrival | Turns with a skipped chunk | Chunks skipped | First audio p95 | Result file |
|---|---|---|---|---|---|
| Ladder A step | 10, 30 s ramp | 0% | 0% | 5.2 s | `results/phase6/A-default-2026-10-24T19-13-49/step-010vu-normal.json` |
| Smoke | 10, 5 s ramp | 2 turns with no server audio at all | 14.5% (25/172) | 4.8 s | `results/phase3/smoke-2026-10-24T18-13-33.json` |
| Burst | 10 within 1 s | 10.5% | 9.3% | 5.9 s | `results/phase6/A-burst-*/burst-10vu.json` |
| Spike, 1st minute | 10 (start together) | 13.5% | — | 4.8 s | `results/phase6/A-spike-*/spike.json` |
| Spike, middle | 25 | 82.5% | — | 8.4 s | same |
| Spike, after | back to 10 | 5.9% | — | 6.5 s | same |
| Ladder A step | 25, 30 s ramp | **79.3%** | **56.9%**; 62/261 turns got no server audio | 8.9 s | `…/step-025vu-normal.json` |

Server log at 25 users: 1,486 of 1,982 TTS requests ended as `TtsBusyError`, and accepted ones waited 2.7 s (p50) in the queue. Active TTS requests sat at 12/12. API CPU p95 was 5.5%, event-loop p99 5 ms, RSS 155 MB.

## Reproduce

```bash
# stack up per RUNBOOK.md, then:
npx tsx tests/load/harness/load.ts --mode step --vus 25 --label repro-f001
# read summary.ttsSkipRate / userVisibleErrorRate in the saved JSON
```

## Root cause

The queue was sized when TTS ran in-process (Kokoro on CPU), where parallel inference only split the same cores. Fish Audio is a remote HTTP call: an in-flight request costs the server one socket and almost no CPU. The real limit is now Fish's per-account concurrency/RPM, which the code doesn't know.

## Fix options

| Option | Trade-off | Effort |
|---|---|---|
| A. Raise `TTS_CONCURRENCY` / `TTS_MAX_QUEUE` to Fish's real limit (env only) | Needs the plan limit; past it, Fish returns 429s instead | 15 min |
| B. Per-user fairness in `ttsQueue.ts` (≤2 slots per user, round-robin) | Keeps the bound honest under bursts; small code change | 0.5 day |
| C. Client waits for a slot on `TTS_BUSY` instead of skipping | No missing sentences; longer pauses under overload | 2 h |
| D. Upgrade the Fish plan | Costs money; only if A hits the plan limit | — |

**Recommended:** A now (after checking the plan), then B. The what-if ladder B (queue raised, everything else equal) measured how far A alone goes. See below and [CAPACITY.md](../CAPACITY.md).

## Expected benefit

**Measured (ladder B, `TTS_CONCURRENCY=64`, `TTS_MAX_QUEUE=64`, env only):** 0% skipped chunks and 0% user-visible errors at 1, 5, 10, 25, 50 and 100 users. First-audio p95 stayed at 3.4–3.6 s (vs 8.9 s at 25 users before), and up to 56 TTS requests were in flight at 100 users. The gain only holds if your Fish plan accepts that many concurrent requests; otherwise Fish starts returning 429s, which surface as the same 503 skips. Result: `audit/results/phase6/B-ttsq64-2026-10-24T20-10-41/`.
