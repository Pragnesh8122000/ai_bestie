# audit/: start here

> **In short.** This folder holds the engineering audit and local load test of AI Bestie.
> All load runs use local mocks, so no provider quota is spent.
> The audit started on 2026-10-24. Phases 0–5 are done and Phase 6 (load) is mostly done. **Start with [REPORT.md](REPORT.md), then [DECISIONS.md](DECISIONS.md).** `AUDIT_STATE.md` always says where it stands.

| | |
|---|---|
| Last run | 2026-10-25 (Phases 0–6; Phase 7 skipped; Phase 8 not run) |
| Branch / SHA | `audit/load-test` @ `3042275` |

## Files

| File | What it is | Status |
|---|---|---|
| **`REPORT.md`** | The full report: summary and scores, results, capacity, findings, production readiness | current |
| **`DECISIONS.md`** | What to fix now/next/later, scaling triggers, provider and architecture choices, open questions | current |
| `FINDINGS.md` | Findings register F-001…F-017 with evidence and status | current |
| `findings/` | One write-up per P1 finding (F-001, F-002, F-005) | current |
| `CAPACITY.md` | App capacity on this machine + provider capacity model + what breaks first | current |
| `COST_MODEL.md` | Requests/tokens/characters/audio minutes per turn; quota per 100/1k/10k turns | current |
| `BASELINE.md` | Numbers future runs compare against (machine-readable copy: `results/baseline.json`) | current |
| `RUNBOOK.md` | How to re-run everything without Claude Code. Step 1 = safety gate. | current |
| `CHANGELOG.md` | One entry per audit run | current |
| `AUDIT_STATE.md` | Working progress log | current |
| `results/` | Only `baseline.json` and the accepted Phase 3 safety smoke file are kept. A re-run (see `RUNBOOK.md`) regenerates the rest. | trimmed |
| `scripts/` | `charts.mjs`, `make-baseline.mjs`, `compare-runs.mjs` | — |

## How to read

- `C-xx` = a candidate finding from reading code, not yet proven. `F-xxx` = confirmed by a saved test result.
- The raw run files, charts and per-phase notes were deleted on 2026-11-24 to save space (about 22.7 MB). Numbers in the reports that cite them are from those runs; re-run to reproduce. Anything without a source is labelled *estimate* or *judgment*.
