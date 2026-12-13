# IMPOSSIBLE.md

Empirical log of ambitious tasks the agent tried and failed to pass under real
verification. Re-run entries as checks, prompts, and models improve.

---

## [2026-12-13] Voice reply within 1.5 s of the user's last word

- **Status:** `OPEN`
- **Diagnosis:** `missing-check`
- **Model / Harness:** Claude Opus 5.5, Claude Code (T3 Code)
- **Goal:** User stops speaking → first audible reply, p50 ≤ 1.5 s and p95 ≤ 2.5 s, on real providers.
- **Prompt used:**
  > Cut AI Bestie voice latency to p50 ≤ 1.5s / p95 ≤ 2.5s; measure first with a real-provider benchmark; levers behind flags; keep only what pays ≥150ms p50.
- **Context:** Branch `audit/load-test`. Streamed TTS shipped (`synthesizeStream`, `client/src/utils/pcmStream.ts`, `tts.ts` `playStream`). Benchmark: `npm run voice-bench -w server`. Write-up: `audit/LATENCY.md`.
- **Failing check:** The pipeline from transcript to first audio now passes: about 1.0 s p50 and 1.3 s p95 with Gemini (`voice-bench`). The end-to-end figure cannot pass. Real browser logs (`voice-report`, 2026-12-03) show the end-of-speech wait at 1615 ms p50 and 1620 ms max: every turn waits out `SILENCE_COMMIT_MS`, so end to end is about 2.6–2.7 s. Shortening that wait or speculating on an interim transcript changes when users get cut off. Nothing here can measure that: there is no recorded-speech browser STT harness and no false-cut-off metric.
- **Next time, try:** Build that check first. Play recorded utterances, some with mid-sentence thinking pauses, through Chrome and Safari `SpeechRecognition` (Playwright with a fake audio input). Record speech-end → commit time and the false-commit rate for each `VITE_STT_SILENCE_MS` value. Then pick the window, or add speculative generation with a server-side draft mode (no persisted message and no quota charge until the turn is committed).
