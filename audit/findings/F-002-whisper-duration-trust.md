# F-002: Whisper fallback bills by bytes but checks a client-claimed duration

> **In short.** The 30-second limit on server transcription is enforced on a header the client sets (`X-Audio-Duration-Ms`). The real limit is 2 MiB of upload, which holds about **11 minutes** of compressed speech.
> OpenAI bills Whisper per audio minute. Any logged-in account (registration is open) can therefore push ~11 billable minutes per request, up to 10 requests a minute.
> Non-audio bytes are forwarded and billed too.

| | |
|---|---|
| Severity | P1 (money at risk; abuse needs only a free account). Judgment. |
| Status | open |
| Date | 2026-10-25, SHA `3042275+dirty` |
| Code | `server/src/routes/transcriptions.ts:17-20` (`express.raw` limit = `TRANSCRIPTION_MAX_BYTES`), `:30-42` (checks only the header), `server/src/config/index.ts:125-129` (2 MiB default), `server/src/services/transcriptionService.ts:35-49` (forwards the bytes) |

## Evidence (measured)

From [results/phase4/functional-2026-10-24T18-57-37.json](../results/phase4/functional-2026-10-24T18-57-37.json):

| Case | Request | Result |
|---|---|---|
| S9 | 2,040,000 random bytes + marker, `Content-Type: audio/webm`, `X-Audio-Duration-Ms: 1000` | **200**. The mock provider received 2,040,383 bytes ≈ 11.3 min at 24 kbit/s Opus. |
| S11 | 5 KB of random bytes labelled `audio/wav` | 200, forwarded to the provider unchecked |
| S5 | honest 30,001 ms header | 413 (the header check itself works) |

## Reproduce

```bash
head -c 2040000 /dev/urandom > /tmp/big.webm
curl -s -X POST http://127.0.0.1:3101/api/transcriptions \
  -H "Cookie: token=<locally minted JWT>" -H 'Content-Type: audio/webm' \
  -H 'X-Audio-Duration-Ms: 1000' --data-binary @/tmp/big.webm
# then: curl -s 127.0.0.1:4013/__mock/stats  → openai.requests incremented, bytes in /__mock/requests
```

(Mock stack only: `tests/load/run-server.sh`. Never point this at the real API.)

## Impact (estimate)

10 requests/min/user × ~11 min ≈ **110 billable minutes per minute per account** ≈ US$0.66/min at whisper-1's public US$0.006/min (verify the current price). One script left running for 10 hours is about US$400 (24 hours: about US$950).

## Fix

1. Derive the byte cap from the duration cap: 30 s of Opus at ≤64 kbit/s ≈ 240 KB, so set `TRANSCRIPTION_MAX_BYTES` ≈ 256 KB. Keep a separate cap for WAV/FLAC if those are allowed.
2. Better: read the real duration server-side from the container header (WebM/Ogg/WAV) and reject a mismatch.
3. Per-user daily minute budget (counter in Mongo), plus magic-byte sniffing (WebM `1A 45 DF A3`, Ogg `OggS`, WAV `RIFF`).

Effort: about 1 hour for 1 + 3's sniffing; half a day with container parsing. Benefit: worst-case spend per request falls ~45×.
