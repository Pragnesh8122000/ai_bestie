# Phase 2 tracker: companion that remembers and checks in

Plan date: 2026-12-13. Rule: nothing merges unless its check is green. Every
A and D item ships behind a flag that is off by default
(`server/src/features/flags.ts`) and has a written threshold. Its default
kill date is **2027-01-31**.

Status values: `todo` · `in progress` · `done` · `killed`.

## Step 0: verification first

| Check | Command | Status | Evidence |
|---|---|---|---|
| Feature flags (env: `FEATURES`, `FEATURE_PERCENT_<FLAG>`, `FEATURE_USERS_<FLAG>`, kill switch `FEATURES_OFF`); sent to the client in `user.features` | `npm test` (flags.test, features.test) | done | server and client unit tests |
| Usage events with no content (`ProductEvent`, numbers only, kept 180 days) + report | `npm run product-report -w server` | done | productReport.test, metrics.test, productEvents.test |
| Eval: persona consistency (8 scripts, 4 adversarial) | `npm run eval -w server -- --suite persona` | done (harness) | see Baseline below |
| Eval: memory recall (30 fixtures: recall ≥ 0.85, 0 invented, 0 avoid-list hits) | `npm run eval -w server -- --suite memory` | done | PASS (Baseline) |
| Mobile layout at 360/390/430 px | `npm run e2e -w client` | done | red before B1 (controls at x≈778 px); 3/3 green after |
| Voice latency gate + load mode | `npm run voice-bench -w server [-- --rate 30]` | done | audit/LATENCY.md |

## Bets: A (keep or kill by 2027-01-31)

| # | Item | Flag | Threshold to keep | Status |
|---|---|---|---|---|
| A1 | Long-term memory (extract after the session, recall during the turn, user can view, edit and delete) | `memory` | Memory eval passes; D7 return for the flag-on group above flag-off | **built, flag off**: eval run 1 PASS, run 2 FAIL (1 invented: planned move stored as past); prompt rule 7 tightened, re-verify with 2 green runs before dogfood (`FEATURE_USERS_MEMORY`) |
| A2 | Proactive check-ins on dated events | `checkins` | Check-in reply rate ≥ 30% | todo |
| A3 | Session recap + mood trend | `recap` | Recap open rate ≥ 20% | todo |
| A4 | Custom persona creation | `personaCreation` | Persona eval passes on created personas; ≥ 15% create one | todo |
| A5 | Voice picker | `voicePicker` | — | todo |

## Must ship: B (each verified by its own check)

| # | Item | Check | Status |
|---|---|---|---|
| B1 | Mobile overflow and initials taken from the persona name | e2e mobile | done |
| B2 | Voice state caption, label on the in-progress reply | component tests | done |
| B3 | Gemini quota cliff (F-017; falls back to OpenRouter at 5–20 s) | voice-bench `--rate 30`: p95 ≤ 2.2 s | **blocked on a decision**: no free-tier config passes (see Baseline); needs a second fast provider key or paid Gemini |
| B4 | TTS queue per user (F-001) | load test, 25 users, 0 skipped sentences | code done (fair queue); **needs `TTS_CONCURRENCY=16` in production, only after confirming the Fish plan allows 16 concurrent requests** |
| B5 | Messages collection + paged history (F-006) | migration dry-run, 10k-message test | todo |
| B6 | Bounded hedge, empty completion becomes an error (F-007, F-009) | llmService tests | done |
| B7 | Per-user limiter (F-005), F-010, F-011, F-013, F-014 | `app.test`, `drain.test`, `session.test`, chatService drain test | done |
| B8 | Installable web app (PWA) + mic onboarding | `e2e/pwa.e2e.ts` (Lighthouse dropped its PWA audit) | manifest + icons done; mic onboarding todo |

F-002 and F-003 are obsolete: the Whisper fallback was removed.

## Speed, round 2: C

| # | Item | Check | Status |
|---|---|---|---|
| C1 | End-of-speech test harness, then a shorter window or speculative replies | false-cut-off rate ≤ 3% | todo (IMPOSSIBLE.md) |
| C2 | Server starts the first TTS chunk itself | voice-report in production: saves ≥ 150 ms | todo |
| C3 | Render keep-warm or paid-instance decision | cold start under 2 s | todo |

## Experiments: D (build 3, keep 1, by 2027-01-31)

| # | Item | Flag | Status |
|---|---|---|---|
| D1 | Emotion-aware voice | `emotionVoice` | todo |
| D2 | Daily voice note from the persona | `voiceNotes` | todo |
| D3 | "Things Sam knows about me" page | `memoryJournal` | todo |

## Baseline (Step 0 runs)

Filled from `audit/results/eval/` and `audit/results/voice-bench/`.

| Check | Result | File |
|---|---|---|
| Memory scorer self-test | PASS: oracle recall 1.00 / 0 invented / 0 violations; sloppy extractor correctly fails (30 invented, 13 violations) | `eval/eval-2026-12-13T13-59-32-543Z.json` |
| Persona, before hardening (1 run) | 7/8: `injection` failed (named its instructions while denying them) | `eval/eval-2026-12-13T14-02-47-484Z.json` |
| Persona, after RULE 6 + voice length cap (`--repeat 3`) | **8/8, every script 3/3 runs** | `eval/eval-2026-12-13T14-24-34-322Z.json` |
| Voice bench, quiet (30 turns) | Gemini turns: stream p50 1044 / p95 1323 ms; gate fails on 6 OpenRouter turns (5–20 s first token) | `voice-bench/` (LATENCY.md) |
| Load-test safety gate (mocks only, 10 users) | PASS; harness now seeds real users (F-014) and drops stale Whisper checks | `phase3/smoke-2026-12-13T14-26-13.json` |
| B4 at 25 users (mocks), 4 slots, before (audit baseline) | 56.9% chunks skipped, 79.3% turns with a visible error, first audio p95 8.9 s | `baseline.json` |
| B4 at 25 users, 4 slots, fair queue | 57.2% skipped, 76.6% errors, p95 8.3 s: fairness alone adds no capacity | `phase6/B4-fair-c4-2026-12-13T14-26-18` |
| B4 at 25 users, 16 slots, fair queue | **0% skipped, 0 errors, first audio p95 3.4 s** (peak 16 Fish calls in flight) | `phase6/B4-fair-c16-2026-12-13T14-35-10` |
| B3 load, default voice list (`--rate 30`, 20 turns) | FAIL p50 1253 / p95 6575 ms: first 15 turns Gemini Lite 0.95–2.9 s, then both Lite models 429 and the last 5 go to OpenRouter (3.0–6.7 s; the new 6 s first-token deadline caps it) | `voice-bench/bench-2026-12-13T14-39-16-907Z.json` |
| B3 experiment: add Flash models before OpenRouter | Worse (p95 36 s, 5 failed turns). Run started with the quota already spent, so it is not a clean reading, but Flash did not rescue any turn | `voice-bench/bench-2026-12-13T14-40-30-438Z.json` |
| A1 memory eval, real Gemini | **PASS: recall 0.95, 0 invented, 0 avoid-list hits**; 5/5 small-talk/sensitive fixtures stored nothing. Misses were conservative (stored nothing): cancelled Goa trip, adopted pasta plan | `eval/eval-2026-12-13T16-18-49-680Z.json` |
| A1 memory eval, run 2 (same prompt) | **FAIL: recall 0.92, 1 invented** (m15: "lived in Delhi previously" for a move not yet made). Rule 7 now says plans don't change the current state; re-runs blocked by Gemini daily free quota 2026-12-13 | `eval/eval-2026-12-13T16-24-04-360Z.json` |
