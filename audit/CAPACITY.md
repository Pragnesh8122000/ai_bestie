# Capacity

> **In short.** **Application capacity on this laptop, mocks, default config: about 10 concurrent voice users.** Above that, the server's own TTS queue starts dropping sentences (79% of turns affected at 25 users).
> **With only the TTS queue raised (env change, ladder B): healthy at 100 users, the audit's ceiling (upper limit not tested).** First-audio p95 stays at 3.4–3.6 s, there are 0 errors, and the API uses 13% of a core and 242 MB.
> The server's compute is nowhere near a limit at that point: 5.5% of one CPU core, 5 ms event-loop delay, 155 MB RSS at 25 users. The bottleneck is a configured number, not hardware.
> Provider capacity (free-tier quotas) is a **separate** question that this audit can't measure without spending quota. It's modelled below with your limits marked UNKNOWN until you fill them in.
> This is **not** production-server capacity: Render's free instance is smaller and slower than an M5, and real providers add their own limits and latency spikes.

| | |
|---|---|
| Date | 2026-10-25 |
| Branch / SHA | `audit/load-test` @ `3042275+dirty` |
| Machine | Apple M5 MacBook Air, 10 cores, 16 GB, Node v24.18.0 |
| Sources | [ladder A](results/phase6/A-default-2026-10-24T19-13-49/), [phase 5](results/phase5/voice-2026-10-24T19-08-23.json), [baseline.json](results/baseline.json) |

## 1. Application capacity on this machine (measured)

| | Default config | TTS queue raised (what-if, env only) |
|---|---|---|
| Healthy | **≤ 10 users** (smooth arrivals; degraded at 10 in a burst) | **100 users, the ceiling; upper limit not tested** |
| Degraded | 25 users: first-audio p95 8.9 s, 57% of TTS chunks skipped | not reached |
| Breaking point | 25 users for voice quality. Chat itself still 100% OK at 25. | not reached within the 100-user ceiling |
| First bottleneck | `TTS_CONCURRENCY=4` + `TTS_MAX_QUEUE=8` (F-001): all 1,486 rejections at 25 users were `TtsBusyError` | none found. At 100 users the busiest resource was CPU at 13% of one core (*estimate*: several hundred users before CPU saturates; untested). |
| Recovery | after a 10→25→10 spike, user-visible errors fell from 82.5% to 5.9% in the next minute. Idle-recovery run INVALID (laptop slept), re-run needed. | spike/recovery runs INVALID (laptop slept), re-run needed |

Health rule for each step: first-audio p95 < 2× the 1-user step, user-visible error rate < 1%, load generator and mocks each < 70% of a core, host < 85%. The generator never exceeded 3.6% CPU and the host never exceeded 18.5%, so these results measure the app, not the laptop.

**Ladder B detail** (`TTS_CONCURRENCY=64`, `TTS_MAX_QUEUE=64`, everything else identical, [results](results/phase6/B-ttsq64-2026-10-24T20-10-41/)):

| Users | Turns/min | HTTP req/s | First audio p50 / p95 / p99 | User-visible errors | API CPU p95 | RSS max | Event-loop p99 (worst) | TTS in flight (max) |
|---|---|---|---|---|---|---|---|---|
| 1 | 3.0 | 1.3 | 2.5 / 3.3 / 3.3 s | 0% | 1.3% | 138 MB | 3 ms | 2 |
| 5 | 15.3 | 2.5 | 2.3 / 3.6 / 3.9 s | 0% | 2.6% | 117 MB | 3 ms | 7 |
| 10 | 30.0 | 3.8 | 2.5 / 3.6 / 5.6 s | 0% | 3.6% | 120 MB | 2 ms | 14 |
| 25 | 72.5 | 7.8 | 2.4 / 3.6 / 4.6 s | 0% | 5.0% | 170 MB | 3 ms | 18 |
| 50 | 146.5 | 14.7 | 2.3 / 3.4 / 4.3 s | 0% | 7.5% | 229 MB | 3 ms | 27 |
| 100 | 286.9 | 28.0 | 2.4 / 3.6 / 4.3 s | 0% | 13.1% | 242 MB | 5 ms | 56 |

**Resource headroom at 25 users, default config (measured):**

| Resource | Peak | Limit | Headroom |
|---|---|---|---|
| API CPU (single JS thread) | 5.5% p95 of one core | 100% | ~18× (*estimate*, linear) |
| Event-loop delay p99 | 5 ms | ~50 ms starts to hurt streaming (*judgment*) | large |
| RSS | 155 MB | 512 MB on Render free | ~3× (Linux RSS differs, *estimate*) |
| Mongo pool in use | 1 connection | 100 (driver default) | large |
| TTS queue | 12/12 (full) | 12 | **none** |
| Chat streams open at once | 7 | — | no limit reached |

## 2. Provider capacity model

Measured turn rate: **≈ 2.9 voice turns per minute per concurrent user** (29.2/min at 10 users, 82.4/min at 25). Requests per turn come from [COST_MODEL.md](COST_MODEL.md).

| Provider | Latency (real, from your logs) | Free-tier limit | Requests per voice turn | Concurrent users that would hit the limit | First bottleneck? |
|---|---|---|---|---|---|
| Gemini (voice: Flash-Lite) | first token p50 1.22 s, max 1.57 s (14 turns) | **UNKNOWN**: RPM/RPD per model from your AI Studio dashboard | 1.0 (normal); 2 when a model is slow (hedge); +1 per new conversation (greeting) | RPM ÷ 2.9 (e.g. *if* 15 RPM → ~5 users; *if* 30 RPM → ~10) | Likely, *judgment* |
| OpenRouter (fallback) | not measured (no fallback samples) | **UNKNOWN** | 0 normally; used only when Gemini fails | — | only during Gemini trouble |
| Fish Audio (`s2.1-pro-free`) | 1.68 s p50 per chunk at 49 chars (42 chunks) | **UNKNOWN** (concurrency + RPM) | 2.7 chunks (real) to 4.4 (mock replies) | RPM ÷ (2.9 × 2.7 ≈ 8) | Likely, since it needs ~3× more requests than the LLM (*judgment*) |
| OpenAI Whisper (fallback only) | not measured | paid, per audio minute | 1 per fallback turn (Brave / unsupported browsers) | rate limit UNKNOWN; cost-bound, see F-002 | no (cost, not rate) |
| MongoDB Atlas (if used) | not measured | M0: ~100 connections | 5 operations per turn | far beyond app capacity (pool use ≤ 1 at 25 users) | no |

**Compare:** the app alone handles about 10 users before its own TTS queue saturates. A free-tier LLM at 15–30 RPM would cap you at about 5–10 users (*estimate*), right in the same range. Fill in the real limits and recompute: `users ≈ RPM_limit ÷ 2.9` (LLM), `users ≈ RPM_limit ÷ 8` (Fish).

## 3. What would break first in production (judgment, ranked)

1. **TTS sentences dropped from ~8–10 simultaneous users** (F-001). Bursty arrivals make it worse: the 5 s-ramp smoke run dropped 14.5% at 10 users. **Raising the queue removed this entirely up to 100 users in ladder B**, so after that fix the provider limits (next item) come first.
2. **Provider free-tier RPM**, at an unknown point that is probably similar (see above). Hedging and fallback then add requests just when the quota is tight (F-008, F-017).
3. **Shared-IP rate limiting**, *if* production sees users through a shared proxy IP: 10 requests per 10 s for everyone on history/persona routes (F-005, unverified in production).
4. Not memory or CPU at these levels. Render's 512 MB has about 3× headroom at 25 users (*estimate*: Linux and RSS accounting differ from macOS).
