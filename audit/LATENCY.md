# Voice latency: bottlenecks and levers (2026-12-13)

Goal: cut the time from when the user stops speaking to when they hear the reply.
Every number here comes from real providers (Gemini Flash-Lite, Fish Audio
`s2.1-pro-free`), not mocks.

- **Benchmark:** `npm run voice-bench -w server`, results in
  [results/voice-bench/](results/voice-bench/). It runs the production code
  in-process (`streamChat` voice mode, the client's `SpeechChunker`, and
  `synthesize` or `synthesizeStream`) and alternates buffered and streamed
  turns, so provider drift affects both equally. It measures **transcript →
  first playable audio**.
- **Browser-side stages:** from `npm run voice-report -w server` over real
  browser logs (`server/logs/voice-metrics-2026-12-03.jsonl`, 7 turns).
- **Tool calling:** the app has none, so it is not a factor.

## Where the time went (before)

| Stage (real browser log, p50) | ms | Owner |
|---|---:|---|
| End-of-speech wait (`SILENCE_COMMIT_MS`; every turn hit the full timer) | 1615 | client STT |
| LLM request → first token | 634 | Gemini |
| First token → first TTS chunk | 63 | chunker |
| **TTS request → audio (whole chunk synthesized before any byte is sent)** | **1670** | **Fish + our buffering** |
| Decode, schedule, output | ~25 | client |
| Server overhead (auth, DB, prompt) | 12–26 | server |

Root cause of the biggest item: Fish Audio streams its audio, with the first
bytes at about 0.4 s. But `fishSynthesize` read the whole body (`arrayBuffer`),
and the client then downloaded it whole and ran `decodeAudioData`. So every
reply waited for the complete chunk to be synthesized, 1.5–3.9 s depending on
its length.

## Levers

| Lever | Measured effect | Verdict |
|---|---|---|
| **Streamed TTS.** Fish PCM is piped through the server (`synthesizeStream`) and played as it arrives (`pcmStream.ts`, `tts.ts` `playStream`, 250 ms prebuffer). | Transcript → first audio, Gemini turns. Run 1 (24 turns): p50 **2611 → 943 ms**, p95 **3047 → 1133 ms**. Run 2 (30 turns, Gemini subset): p50 **2374 → 1044 ms**, p95 **3234 → 1323 ms**. No mid-chunk stalls on any turn at any prebuffer from 0 to 600 ms. | **Keep.** Default on, kill switch `TTS_STREAM=false`. |
| Fish `latency=low` (instead of `balanced`) | First byte p50 401 ms vs 387 ms; first audio p50 1022 ms vs 943 ms | **Kill.** No gain. |
| Shorter voice system prompt | Prompt is ~550 words (~800 tokens); can't move Flash-Lite time to first token by 150 ms | **Kill.** Not attempted. |
| Lower `LLM_VOICE_HEDGE_MS` (2000 ms) | Dec time to first token: p50 590, max 637 (hedge never fires). Nov: p50 1309, p90 2256. A 1200 ms hedge would have doubled LLM requests on about 75% of Nov turns. | **Defer.** This is a quota-versus-tail trade-off for the owner. |
| End-of-speech wait (1.6 s on every turn) | Not measurable without a real-speech browser harness | Made tunable (`VITE_STT_SILENCE_MS`, default unchanged). Logged in `IMPOSSIBLE.md`. |

## Result

- **Transcript → first audio: about 1.0 s p50** (was about 2.5 s) on the
  Gemini path.
- **User stops speaking → first sound: about 2.6–2.7 s** (was about 4.2 s).
  This is the 1.6 s end-of-speech wait plus about 1.0 s of pipeline, plus
  client↔Render network time, which this benchmark doesn't include. The
  original 1.5 s target for this end-to-end figure is **not met**: the
  end-of-speech wait alone exceeds it. See `IMPOSSIBLE.md`.

## Risks found while measuring

- **Gemini free-tier rate limits.** Back-to-back benchmark runs (about 24
  requests a minute) pushed Gemini into a 429 cooldown. Voice turns then fell
  back to OpenRouter `nemotron-3-ultra:free`, with **5–20 s to first token**
  (run 2, turns 17–22: first audio up to 21 s). A shared key under real
  multi-user load will hit the same cliff. Options: a paid Gemini tier, or a
  faster fallback model; verify any OpenRouter id against
  `GET /api/v1/models` first.
- **Render free-tier cold start.** Not measured here. The first request after
  idle waits for the instance to wake. A keep-warm ping or a paid instance
  removes it.

## Next levers, in order of expected gain

1. **End-of-speech detection** (up to −1 s a turn). Either try
   `VITE_STT_SILENCE_MS≈1000` on a Preview build with real speakers, or add
   speculative generation: start the LLM on a stable interim transcript, and
   have the server persist the message only on commit. The second needs a
   server-side "draft" mode so aborted speculation neither stores a message
   nor counts against the quota.
2. **Server-initiated first TTS chunk.** The server already sees the tokens.
   Starting Fish there removes one client → server round trip from the first
   chunk (Vercel → Render). Measure that leg in production with
   `voice-report` first: it is 9 ms locally.
3. Retune `SpeechChunker` for streaming. First-byte time grows with text
   length (about 0.4 s at 30–80 chars, up to 1.3 s at about 120 chars), so
   the first chunk should stay short. The 1.6× growth rule assumed buffered
   synthesis.
