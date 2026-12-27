# F-005: the global API rate limit is per IP, not per user

> **In short.** The 10-requests-per-10-seconds limit on most `/api` routes runs **before** authentication. So it can't see the user and keys on the client IP.
> Users behind one IP (office, mobile carrier NAT, or possibly the Vercel → Render proxy hop) share one bucket. Meanwhile one user rotating IPs is never limited.
> Whether production users share an IP is **unverified**. If they do, history, persona and conversation-list requests start failing for everyone at about 1 request per second in total.

| | |
|---|---|
| Severity | P1 *provisional*: P1 if production `req.ip` is shared, P3 if not. Judgment. |
| Status | open (production IP behaviour unverified) |
| Date | 2026-10-25, SHA `3042275+dirty` |
| Code | `server/src/app.ts:79` (`app.use('/api', apiRateLimiter)` before routers that call `requireAuth`), `server/src/middleware/auth.ts:55` (`req.userId || req.ip`, where `userId` is always unset at that point), `server/src/app.ts:25` (`trust proxy` 1) |

## Evidence (measured)

From [results/phase4/functional-2026-10-24T18-57-37.json](../results/phase4/functional-2026-10-24T18-57-37.json):

| Case | Setup | Result |
|---|---|---|
| R1 | one user, one IP, 12 × `GET /api/personas` | `200×10, 429×2` (the limit works) |
| R2 | **same user, 12 different IPs** | **12 × 200** (never limited, so not keyed on the user) |
| R3 | user A makes 10 requests, then user B from the **same IP** | **B's first request → 429** |

Chat streaming, TTS, STT and metrics have their own limiters keyed correctly on the user, because they run after `requireAuth` (R4: chat 20/min per user, verified).

## Reproduce

```bash
npx tsx tests/load/harness/functional.ts --only R1,R2,R3
```

## Production check (open question)

The SPA calls `/api/*` on Vercel, which rewrites to `https://ai-bestie-api.onrender.com`. Render adds its own proxy. With `trust proxy` = 1, Express takes the right-most `X-Forwarded-For` entry. Depending on what Render appends, that's either the real client or a Vercel egress address. Log `req.ip` and `req.headers['x-forwarded-for']` for two users on different networks to find out.

## Fix

1. Key the general limiter on the user. Mount it after `requireAuth` (per router), or use a `keyGenerator` that verifies the cookie JWT itself. Fall back to IP only for anonymous routes.
2. Set `trust proxy` to the actual number of proxy hops (or to Vercel/Render's ranges) so `req.ip` is the real client for the remaining IP-keyed limiters (auth: 5/10 min).

Effort ~1 hour. Benefit: one user's (or one office's) burst can no longer 429 everyone else.
