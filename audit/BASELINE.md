# Baseline: the numbers future runs are compared against

> **In short.** On this laptop, with mocked providers and default config, AI Bestie serves **10 concurrent voice users cleanly** and degrades badly at 25, because of the TTS queue (F-001).
> The server's own overhead on a voice turn is **26 ms p50 / 36 ms p95**. Everything else is provider time.
> A machine-readable copy is in [results/baseline.json](results/baseline.json). Compare a new run with `node audit/scripts/compare-runs.mjs audit/results/baseline.json <new ladder dir>`.
> Ladder B (TTS queue raised by env) is recorded as a what-if row, not as the baseline: the baseline is the default config that production runs today.

| | |
|---|---|
| Date | 2026-10-25 |
| Branch / SHA | `audit/load-test` @ `3042275+dirty` (Phase 1 wiring uncommitted; app logic unchanged) |
| Machine | Apple M5 MacBook Air (fanless), 10 cores, 16 GB, macOS (Darwin 27.0.0), Node v24.18.0, `ulimit -n` 1048576 |
| Server | production build (`node dist/loadtest/entry.js`), `NODE_ENV=loadtest`, default config (`TTS_CONCURRENCY=4`, `TTS_MAX_QUEUE=8`) |
| Mocks | `normal` profile, calibrated from real logs (LLM time to first token median 1.2 s; TTS 400 ms + 25 ms/char), seed 42 |
| Workload | 80% browser-STT turns / 20% server STT; real client `SpeechChunker`; 2 TTS requests in flight; listen to the end; think log-normal (median 5 s, p95 15 s) |
| Rebuild | `node audit/scripts/make-baseline.mjs --ladder <dir> --phase5 <file> [--soak …] [--fault …]` |

"p50/p95" = 50% / 95% of turns were faster than this. "First audio" = turn start → first TTS audio received by the client.

## Key metrics

| Metric | Value | Measured in |
|---|---|---|
| **Healthy capacity (default config)** | **10 concurrent users** (first unhealthy step: 25) | [ladder A](results/phase6/A-default-2026-10-24T19-13-49/ladder-summary.json) |
| First token p50 / p95 (1 user) | 1291 / 1730 ms | [phase 5](results/phase5/voice-2026-10-24T19-08-23.json) |
| First audio p50 / p95, browser STT (1 user) | 2659 / 4194 ms | phase 5 |
| Server STT round trip p50 / p95 | 539 / 1072 ms | phase 5 |
| **App overhead on first-audio path p50 / p95** | **26 / 36 ms** | phase 5 |
| …of which chat (auth + 4 DB ops + prompt) / TTS proxy / STT proxy, p50 | 14 / 9 / 10 ms | phase 5 |
| RSS at rest / at 10 users / at 25 users | 105 / 111 / 155 MB | ladder A |
| API CPU p95 at 10 / 25 users | 3.2% / 5.5% of one core | ladder A |
| Event-loop delay, worst p99 at 25 users | 5 ms | ladder A |
| User-visible error rate at 10 / 25 users | 0% / **79.3%** (turns with a skipped TTS chunk) | ladder A |
| Turn (chat) error rate at 25 users | 0% | ladder A |
| LLM retry amplification, `normal` | 1.00 upstream calls per turn | ladder A |
| LLM amplification, forced faults (deterministic) | voice: ×3 on double 429; text: ×7 (all-Gemini 429), ×12 (all fail) | [phase 4](results/phase4/functional-2026-10-24T18-57-37.json) |
| `unstable` profile at 10 users: failed turns / user-visible errors / amplification (LLM, TTS) | 0% / 8.1% / 1.05×, 1.01× | `results/phase6/A-unstable-2026-10-24T19-32-20/` |
| `degraded` profile at 10 users: failed turns / user-visible errors / first-audio p95 / amplification (LLM, TTS) | 5.3% / 34.7% / 13.2 s / 1.05×, 0.92× | `results/phase6/A-degraded-2026-10-24T19-35-51/` |
| Soak (6 users, 30 min): turns / errors; RSS start → end; used heap start → end | 561 / 0%; 109 → 120 MB; 34 → 36 MB | `results/phase6/A-soak-2026-10-24T19-39-21/` |
| Capacity with TTS queue raised to 64/64 (what-if, env only) | **healthy at 100 users** (ceiling); first-audio p95 3.6 s; API CPU p95 13.1%; RSS 242 MB; 0% errors | [ladder B](results/phase6/B-ttsq64-2026-10-24T20-10-41/) |

## Per-step table (ladder A, default config)

| Users | Turns | Turns/min | HTTP req/s | First audio p50 / p95 / p99 | First token p95 | First TTS request p95 | App overhead p95 | User-visible errors | TTS chunks skipped | API CPU p95 | RSS max |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 9 | 3.0 | 1.3 | 2545 / 3277 / 3277 ms | 1573 ms | 1849 ms | 26 ms | 0% | 0% | 1.2% | 105 MB |
| 5 | 43 | 14.2 | 2.4 | 2426 / 3884 / 4072 ms | 1570 ms | 2168 ms | 32 ms | 0% | 0% | 2.5% | 110 MB |
| 10 | 91 | 29.2 | 3.7 | 2646 / 5220 / 7168 ms | 1569 ms | 3534 ms | 2062 ms* | 0% | 0% | 3.2% | 111 MB |
| 25 | 261 | 82.4 | 13.2 | 5865 / 8934 / 9987 ms | 1682 ms | 5946 ms | 5615 ms* | **79.3%** | **56.9%** | 5.5% | 155 MB |

\* From 10 users up, "app overhead" is dominated by **waiting in the server's own TTS queue**. That's app time, not provider time, which is exactly F-001.

Notes:
- The 1-user step has only 9 turns, so its p95 is noisy. The 40-turn Phase 5 run is the steadier single-user reference.
- A 10-user smoke run with a 5 s ramp (synchronised starts) skipped 14.5% of TTS chunks ([phase3](results/phase3/smoke-2026-10-24T18-13-33.json)), while the 30 s-ramp ladder step skipped 0%. So 10 users sits right at the edge: how bursty the arrivals are decides it.
