# Runbook: re-running the mock load tests yourself

> **In short.** Four local processes: MongoDB, the mock providers, the API (production build, load-test mode) and the test harness.
> **Step 1 is always the safety gate.** If it doesn't print `"passed": true`, stop: something could reach a real provider.
> No real key is needed or used. The API runs in an empty environment with fake keys only.

| | |
|---|---|
| Written | 2026-10-24, updated 2026-10-25 (covers Phases 1–6) |
| Needs | Node 24, `mongod` on PATH (`brew install mongodb-community`), `npm install` done at the repo root |

## 0. Setup (once per session)

```bash
npm run build -w server                    # production build incl. dist/loadtest/entry.js
node tests/fixtures/make-fixtures.mjs      # only if tests/fixtures/*.mp3|wav are missing
ulimit -n                                  # should be >= 10240 (was 1048576 on the audit machine)
# Long runs: plug in AC power and keep the lid OPEN. On battery, or with the lid closed,
# macOS sleeps despite `caffeinate` (this invalidated two runs on 2026-10-25).
# Afterwards, check `pmset -g log | grep -i 'Entering Sleep'` covers no part of the run.
tests/load/mongo.sh start                  # throwaway mongod on 127.0.0.1:27027
node tests/load/mocks/server.mjs --profile normal --seed 42 &      # mocks on :4011-4014
tests/load/run-server.sh VOICE_METRICS_DIR="$PWD/audit/results/<run>/server-metrics" &   # API on :3101
```

**Expected safe output** from the API (if any line shows a non-`127.0.0.1` host, stop):

```
LOAD TEST PROVIDER MODE: MOCK
  GEMINI_BASE_URL      -> 127.0.0.1 (4011)
  OPENROUTER_BASE_URL  -> 127.0.0.1 (4012)
  OPENAI_BASE_URL      -> 127.0.0.1 (4013)
  FISH_API_BASE_URL    -> 127.0.0.1 (4014)
  MONGODB_URI          -> 127.0.0.1 (27027)
```

If the API prints `LOAD TEST REFUSED TO START: …`, the guard is doing its job. Fix the variable it names in `tests/load/.env.loadtest`; never put a real key there.

## 1. Safety gate (every session, before any load)

```bash
npx tsx tests/load/harness/smoke.ts --vus 10 --sec 60
```

Passes only if `blockedOutbound = 0`, no non-mock key reached a mock, and mock counts match the harness's. Results go to `audit/results/phase3/smoke-<timestamp>.json`. At any time, `curl -s 127.0.0.1:3901/__loadtest/stats | grep blockedOutbound` must show `0`.

## 2. Test suites (after the gate passes)

| What | Command | Time | Output |
|---|---|---|---|
| Functional & negative (85 cases) | `npx tsx tests/load/harness/functional.ts` (`--only A1,R2` for a subset) | ~5 min (SF3 deliberately leaves one hung call for 2 min) | `audit/results/phase4/functional-*.json` |
| Voice pipeline + SSE correctness | `npx tsx tests/load/harness/voice.ts` (`--only baseline,sse,c04,history,races`) | ~9 min | `audit/results/phase5/voice-*.json` |
| Shutdown + Mongo-down (restarts processes) | `npx tsx tests/load/harness/disruptive.ts` | ~1.5 min | `audit/results/phase5/disruptive-*.json` |
| Load ladder (stops at the first unhealthy step; ceiling 100) | `caffeinate -dimsu npx tsx tests/load/harness/load.ts --mode ladder --label A-default` | ≤ 20 min | `audit/results/phase6/<label>-<ts>/ladder.csv` + per-step JSON |
| One step / fault profile | `… load.ts --mode step --vus 10 --profile unstable` (`degraded`, `slow`, `fast`) | ~3.5 min | `…/step-*.json` |
| Spike | `… load.ts --mode spike --low 10 --high 25` | 3 min | `…/spike.json` |
| Burst | `… load.ts --mode burst --vus 10` | ~1.5 min | `…/burst-*.json` |
| Soak | `caffeinate -dimsu npx tsx tests/load/harness/load.ts --mode soak --vus 6 --minutes 30` | 30 min | `…/soak-*.json`, `soak-memory-10s.json` |
| Recovery (idle sampling after stress) | `… load.ts --mode recovery --minutes 5` | 5 min | `…/recovery.json` |
| What-if: bigger TTS queue | restart the API with `tests/load/run-server.sh TTS_CONCURRENCY=64 TTS_MAX_QUEUE=64 VOICE_METRICS_DIR=…`, then a ladder with `--label B-ttsq64` | ≤ 20 min | `…/B-ttsq64-*/` |

Health rule used by the ladder: first-audio p95 < 2× the 1-user step, user-visible error rate < 1% (a turn with any skipped TTS chunk counts as an error), generator/mock CPU < 70% of a core, host CPU < 85%. If a CPU rule trips, the result measures the laptop, not the app.

## 3. Charts, baseline, comparison

```bash
node audit/scripts/charts.mjs --ladder "Default config=audit/results/phase6/<A dir>" [--ladder "Queue raised=…/<B dir>"] [--soak …/soak-memory-10s.json]
node audit/scripts/make-baseline.mjs --ladder <A dir> --phase5 audit/results/phase5/voice-<ts>.json [--soak …] [--fault unstable=<step json>]
node audit/scripts/compare-runs.mjs audit/results/baseline.json audit/results/phase6/<new ladder dir>   # → audit/COMPARISON_<date>.md
```

Compare only runs with the same mock profile, seed, machine and workload. Note any difference in `CHANGELOG.md`.

## 4. Reading results

- Each JSON file has `meta` (git SHA, command, profile, seed), `summary` (percentiles per stage, error rate, mock counters, resource percentiles), the raw `turns` and the 1 s `samples`.
- Stage names: `firstTokenMs` = send → first LLM token at the client. `firstAudioMs` = turn start → first TTS audio received (the "speech end → first sound" latency). `playbackEndMs` = when the simulated listener finishes hearing the reply.
- Server-side per-request timings are in `server-metrics/voice-metrics-*.jsonl` (`chat.turn`, `tts.synth`, `stt.transcribe`).

## 5. Teardown

```bash
pkill -f dist/loadtest/entry.js; pkill -f tests/load/mocks/server.mjs
tests/load/mongo.sh stop        # or `wipe` to delete the test data
```
