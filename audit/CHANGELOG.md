# Audit changelog

One entry per audit run. Newest first.

## 2026-10-25: first audit, Phases 4–6 + report files

- **SHA:** `3042275` + uncommitted wiring (no app logic changes).
- **What ran:**
  - Phase 4: 85 functional/negative cases.
  - Phase 5: voice stages, SSE at 1–100, early disconnect, history size, races, shutdown, Mongo down.
  - Phase 6: ladder A, spike, burst, fault profiles, 30-minute soak, ladder B (queue what-if).
- **Headline (measured):**
  - App overhead 26 ms p50 per voice turn.
  - SSE 100/100 correct.
  - Healthy capacity **10 users** (default config); 25 users → 79% of turns lose sentences (F-001).
  - With only the TTS queue raised (env): **healthy at 100 users** (ceiling), CPU 13%.
  - 30 min soak clean.
  - B spike + recovery INVALID (laptop slept; re-run needed).
  - 17 findings (3 × P1).
- **Report files added:** `REPORT.md`, `DECISIONS.md`, `CAPACITY.md`, `COST_MODEL.md`, `BASELINE.md` + `results/baseline.json`, `findings/`, `charts/`, `scripts/`.

## 2026-10-24: first audit, Phases 0–3

- **SHA:** `3042275` (`origin/main`) + uncommitted Phase 1 wiring on `audit/load-test`.
- **What changed:**
  - Provider base-URL overrides (defaults unchanged).
  - Load-test entry point with preflight refusals and an outbound guard.
  - Mocks calibrated from your real metric logs.
  - Harness that reuses the client `SpeechChunker`.
- **Headline (10 users, `normal` profile, measured):**
  - Safety gate passed: 0 blocked outbound calls, 0 real keys.
  - Time to first token p50 1.23 s; first audio p50 2.74 s, p95 4.85 s.
  - **14.5% of TTS chunks rejected by a full queue** (F-001).
- **Previous run:** none. `audit.md` (2026-07) is an unrelated older code review.
