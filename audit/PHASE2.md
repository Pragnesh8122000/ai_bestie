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
| Eval: memory recall (30 fixtures: recall ≥ 0.85, 0 invented, 0 avoid-list hits) | `npm run eval -w server -- --suite memory` | pending A1 | scorer self-test below |
| Mobile layout at 360/390/430 px | `npm run e2e -w client` | done (harness); **red until B1** | catches header controls at x≈778 px |
| Voice latency gate + load mode | `npm run voice-bench -w server [-- --rate 30]` | done | audit/LATENCY.md |

## Bets: A (keep or kill by 2027-01-31)

| # | Item | Flag | Threshold to keep | Status |
|---|---|---|---|---|
| A1 | Long-term memory (extract after the session, recall during the turn, user can view, edit and delete) | `memory` | Memory eval passes; D7 return for the flag-on group above flag-off | todo |
| A2 | Proactive check-ins on dated events | `checkins` | Check-in reply rate ≥ 30% | todo |
| A3 | Session recap + mood trend | `recap` | Recap open rate ≥ 20% | todo |
| A4 | Custom persona creation | `personaCreation` | Persona eval passes on created personas; ≥ 15% create one | todo |
| A5 | Voice picker | `voicePicker` | — | todo |

## Must ship: B (each verified by its own check)

| # | Item | Check | Status |
|---|---|---|---|
| B1 | Mobile overflow and initials taken from the persona name | e2e mobile (currently red) | todo |
| B2 | Voice state caption, label on the in-progress reply | component tests | todo |
| B3 | Gemini quota cliff (F-017; falls back to OpenRouter at 5–20 s) | voice-bench `--rate 30`: p95 ≤ 2.2 s | todo |
| B4 | TTS queue per user (F-001) | load test, 25 users, 0 skipped sentences | todo |
| B5 | Messages collection + paged history (F-006) | migration dry-run, 10k-message test | todo |
| B6 | Bounded hedge, empty completion becomes an error (F-007, F-009) | llmService tests | todo |
| B7 | Per-user limiter (F-005), F-010, F-011, F-013, F-014 | route tests | todo |
| B8 | Installable web app (PWA) + mic onboarding | Lighthouse PWA | todo |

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
