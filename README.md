# AI Bestie

> A real-time voice chatbot in TypeScript: streamed LLM replies, interruptible speech, provider failover, and per-turn latency tracing.

AI Bestie is a full-stack voice and text chatbot with two personas, Friend and Mentor. You talk, it streams a reply token by token, speaks it sentence by sentence, and stops when you cut in. Every voice turn is traced from the end of your speech to the first audio, so latency is measured, not guessed.

## Demo video

A 28-second screen recording of an immersive voice call with Sam. Turn on sound to hear the conversation.

[![Watch the AI Bestie voice call demo](docs/demo/ai-bestie-demo.jpg)][demo-video]

[Play the demo video][demo-video]

[demo-video]: https://cdn.jsdelivr.net/gh/Pragnesh8122000/ai_bestie@2bee92040977d18460134a6c92247579d62e804b/docs/demo/ai-bestie-demo.mp4

## ⏱ Latency

Each voice turn carries one `turnId` from the browser to the server. The browser records when speech ended, when the transcript landed, when the first LLM token arrived and when the first audio played; the server logs its own STT, LLM and TTS timings under the same id. `voice-report` joins them.

```bash
npm run voice-report -w server -- --last 50              # per-turn breakdown + summary
npm run voice-report -w server -- --last 50 --markdown   # p50/p95 table for this README
```

Measured on 2026-12-13 against the real providers (Gemini Flash-Lite, Fish Audio `s2.1-pro-free`) with `npm run voice-bench -w server`, which runs the production voice path in-process. Numbers are from 12 streamed turns in run 1; run 2 (30 turns) landed within about 100 ms. Full write-up: [audit/LATENCY.md](audit/LATENCY.md).

| Step | p50 (ms) | p95 (ms) |
| --- | ---: | ---: |
| Transcript to first LLM token | 496 | 685 |
| Transcript to first speakable chunk | 551 | 686 |
| TTS request to first audio bytes (streamed) | 387 | 451 |
| **Transcript to first audio** | **943** | **1133** |
| Transcript to first audio, before streamed TTS | 2611 | 3047 |

- **Streaming TTS cut first audio by about 1.6 s.** Fish Audio PCM is piped through the server and played as it arrives, instead of waiting for each chunk to finish.
- **What the user feels is about 2.6 s.** That is the 1.6 s end-of-speech wait plus about 1 s of pipeline, plus network. The end-of-speech wait is now the biggest lever.
- **The tail depends on the free tier.** When Gemini rate-limits, voice turns fall back to free OpenRouter models and first audio can take 5 to 20 s.

```bash
npm run voice-bench -w server   # transcript -> first audio against real providers (uses API quota)
```

## 🔁 How the voice loop works

1. **Listen.** Browser speech recognition commits a turn after 1.6 s of silence, or 2.4 s when the sentence looks unfinished (it ends on trailing punctuation or a word like "and" or "the"). It runs in Chrome, Edge and Safari; Brave gets a clear message instead, because its built-in speech recognition always fails with a network error.
2. **Think.** The transcript streams to the LLM over SSE. Voice turns use a fast model list and a hedged request: if no token arrives in time, the next model is raced alongside, and the first token wins.
3. **Speak.** The reply is cut into speakable chunks as tokens arrive. The first chunk is kept short so audio starts early. Fish Audio streams raw PCM through the server, and the browser starts playing after a 250 ms buffer instead of waiting for the whole chunk.
4. **Interrupt.** While the persona speaks, a silent listener watches for barge-in. It ignores words that match the persona's own reply (speaker echo) and single unstable words, then cuts playback and the stream.
5. **Fall back.** Gemini falls back to OpenRouter; Fish Audio falls back to the browser voice, locked per session so one reply never switches voices.

## ✨ Key Features

- **2 Companion Archetypes** — Friend and Mentor — each with unique voice, traits, and behavioral rules
- **5-Trait Personality Sliders** — Fine-tune directness, warmth, proactivity, depth, and accountability within archetype bounds
- **Real-Time Streaming Chat** — Token-by-token SSE streaming with Gemini Flash (free tier, primary) falling back to OpenRouter (free models), avatar state animations (idle → thinking → speaking)
- **Password + Google Sign-In** — Google Identity Services ID tokens are verified server-side, then reuse the same HTTP-only JWT session as password accounts
- **Voice Conversation** — Immersive orb-first chat with browser speech recognition (Chrome, Edge and Safari). Voice replies use Fish Audio's hosted neural TTS and fall back to browser speech synthesis when needed.
- **Session Memory** — Last 20 messages kept in the conversation for context
- **Long-Term Memory (beta, behind the `memory` flag)** — Facts are extracted once a conversation goes quiet, added to the prompt on later turns, and can be listed, edited or wiped by the user
- **Evals** — Real-LLM eval suites for persona behaviour and memory extraction (`npm run eval -w server`)
- **5-Layer System Prompts** — Identity → Voice → Rules → Context → Calibration, with Chain-of-Persona self-check
- **8 Avatar Options** — Placeholder SVG avatars (Friend/Mentor)

## 🛠 Tech Stack

| Layer           | Technology                                   | Purpose                                                        |
| --------------- | -------------------------------------------- | -------------------------------------------------------------- |
| **Frontend**    | React 19 + Vite                              | SPA with hot reload                                            |
| **Styling**     | Tailwind CSS 4                               | Utility-first responsive design                                |
| **State**       | Zustand 5                                    | Lightweight client state management                            |
| **HTTP**        | Axios                                        | API client with credentials                                    |
| **Backend**     | Express 5                                    | REST API + SSE streaming                                       |
| **Database**    | MongoDB (local or Atlas free tier)           | Document store                                                 |
| **ODM**         | Mongoose 8                                   | Schema validation, hooks, virtuals                             |
| **Auth**        | Passport.js + Google Identity Services + JWT | Password/Google login, HTTP-only cookie session (7-day expiry) |
| **Validation**  | Zod 3                                        | API input validation                                           |
| **LLM (Chat)**  | Gemini Flash (free) → OpenRouter (free)      | Streaming conversation, primary + fallback                     |
| **Voice (STT)** | Web Speech API (browser)                       | Mic → text input; Chrome, Edge and Safari                    |
| **Voice (TTS)** | Fish Audio API → Web Speech fallback         | Text → spoken replies (hosted neural voice)                    |
| **Security**    | Helmet, CORS, Rate Limiting                  | Production hardening                                           |

## 📁 Project Structure

```
ai-bestie/
├── client/                    # React 19 + Vite frontend
│   ├── src/
│   │   ├── api/               # Axios client + API modules
│   │   │   ├── client.ts      # Base axios instance (withCredentials)
│   │   │   ├── auth.ts        # Auth API (register/login/Google/logout/me)
│   │   │   ├── avatar.ts      # Avatar list API
│   │   │   ├── conversation.ts # Conversation + SSE streaming API
│   │   │   └── persona.ts    # Persona CRUD API
│   │   ├── components/        # Reusable UI components
│   │   │   ├── ChatInput.tsx  # Auto-resize textarea + mic + send
│   │   │   ├── ChatWindow.tsx # Message list + streaming cursor + orb
│   │   │   ├── GoogleSignInButton.tsx # Google Identity Services UI
│   │   │   ├── VoiceModeControl.tsx # Accessible On/Off TTS switch
│   │   │   └── VoiceOrb.tsx   # Breathing ember orb (avatar states)
│   │   ├── pages/             # Route-level pages
│   │   │   ├── LoginPage.tsx
│   │   │   ├── RegisterPage.tsx
│   │   │   ├── ChatPage.tsx
│   │   │   ├── SwitchPersonaPage.tsx # Existing-persona selector (creation disabled)
│   │   │   └── GuestChatPage.tsx # Read-only preview for unauthenticated guests
│   │   ├── stores/            # Zustand state stores
│   │   │   ├── authStore.ts   # Auth state (user, login, logout)
│   │   │   ├── chatStore.ts   # Chat + avatar state machine
│   │   │   └── personaStore.ts # Persona CRUD state
│   │   ├── utils/
│   │   │   ├── speech.ts      # Web Speech STT + streaming-sentence TTS
│   │   │   └── persona.ts     # Archetype display-name lookup (with fallback)
│   │   ├── styles/
│   │   │   └── globals.css    # Tailwind imports + animation keyframes
│   │   ├── App.tsx            # Routes + auth guards
│   │   └── main.tsx           # Entry point (BrowserRouter)
│   ├── index.html
│   ├── vite.config.ts
│   ├── tsconfig.json
│   └── package.json
│
├── server/                    # Express 5 backend
│   ├── public/avatars/        # 8 SVG avatar images + manifest.json
│   ├── src/
│   │   ├── config/
│   │   │   ├── index.ts       # Centralized env config
│   │   │   ├── database.ts    # Mongoose connection + retry
│   │   │   └── passport.ts   # Local strategy setup
│   │   ├── data/
│   │   │   ├── archetypes.ts # 2 archetype configs (traits, voice, ranges)
│   │   │   └── avatarManifest.ts # 8 avatar entries + helpers
│   │   ├── middleware/
│   │   │   └── auth.ts       # requireAuth, optionalAuth, rate limiters
│   │   ├── models/
│   │   │   ├── User.ts        # Password/Google identities + bcrypt pre-save
│   │   │   ├── Persona.ts     # Archetype + traits + getSystemPrompt()
│   │   │   └── Conversation.ts # Messages array + soft-delete + helpers
│   │   ├── routes/
│   │   │   ├── auth.ts        # Register/login/Google/logout/me
│   │   │   ├── avatars.ts     # List + filter avatars
│   │   │   ├── personas.ts    # CRUD + archetypes endpoint
│   │   │   └── conversations.ts # CRUD + SSE streaming
│   │   ├── services/
│   │   │   ├── chatService.ts # Stream orchestration
│   │   │   ├── googleAuthService.ts # Verified ID-token identity resolution
│   │   │   ├── llmService.ts  # Gemini (primary) + OpenRouter (fallback) streaming
│   │   │   └── personaService.ts # Prompt assembly + archetype helpers
│   │   ├── validations/
│   │   │   ├── auth.ts        # Login/register Zod schemas
│   │   │   └── persona.ts    # Create/update persona Zod schemas
│   │   ├── utils/
│   │   │   ├── jwt.ts         # Sign/verify + cookie helpers
│   │   │   └── errors.ts      # AppError + catchAsync + global handler
│   │   ├── app.ts             # Express app (middleware + routes)
│   │   ├── server.ts          # Entry point (connect DB → listen)
│   │   └── seed.ts            # Test user + default persona
│   ├── tsconfig.json
│   └── package.json
│
├── docs/                      # Documentation
│   ├── phase-1-specification.md
│   ├── architecture.md
│   ├── api-reference.md
│   ├── memory-system.md
│   ├── persona-system.md
│   ├── chat-streaming.md
│   ├── voice-stt-tts-audit.md
│   └── deployment.md
│
├── package.json               # Monorepo root (workspaces)
└── .env.example               # Environment variables template
```

## 🚀 Quick Start

### Prerequisites

- **Node.js** 20+
- **MongoDB** 6+ (local or Atlas)
- **Gemini API key** (free tier at [aistudio.google.com](https://aistudio.google.com/apikey)) — primary chat model
- **OpenRouter API key** (free tier works) — fallback chat provider

- **npm** 10+

### 1. Clone & Install

```bash
git clone <repo-url> ai-bestie
cd ai-bestie
npm install
```

### 2. Environment Setup

```bash
# The server reads the repository root .env.
cp .env.example .env

# Vite reads client-local environment files. Copy the same public Google Web
# client ID here when Google sign-in is enabled.
printf 'VITE_GOOGLE_CLIENT_ID=%s\n' '1234567890-example.apps.googleusercontent.com' > client/.env.local
```

Edit `.env` with your values:

```env
PORT=3001
NODE_ENV=development
MONGODB_URI=mongodb://localhost:27017/ai-bestie
JWT_SECRET=your-secret-key-change-in-production
CLIENT_URL=http://localhost:5173

# Optional Google sign-in — same public Web OAuth client ID in both places.
# No Google client secret is used by this SPA flow.
GOOGLE_CLIENT_ID=1234567890-example.apps.googleusercontent.com
VITE_GOOGLE_CLIENT_ID=1234567890-example.apps.googleusercontent.com

# LLM — Gemini Flash is the PRIMARY chat model (free tier, get a key at https://aistudio.google.com/apikey)
GEMINI_API_KEY=your-gemini-api-key
GEMINI_MODEL=gemini-3.8-flash
GEMINI_FALLBACK_MODELS=gemini-3.7-flash,gemini-3.5-flash-lite

# LLM — OpenRouter is the FALLBACK provider (free, https://openrouter.ai/keys)
OPENROUTER_API_KEY=your-openrouter-api-key
OPENROUTER_MODEL=google/gemma-4-31b-it:free
```

### 3. Start MongoDB

```bash
# Local MongoDB
mongod --dbpath /path/to/data

# Or use MongoDB Atlas connection string in MONGODB_URI
```

### 4. Seed the Database

Set `SEED_USER_EMAIL` and `SEED_USER_PASSWORD` in your local `.env` (never commit them), then:

```bash
npm run seed
```

This creates that test user with a default Mentor persona named "Atlas". Seeding is refused when `NODE_ENV=production`.

### 5. Start Development

```bash
# Start both server + client
npm run dev

# Or start separately:
npm run dev:server   # Express on :3001
npm run dev:client   # Vite on :5173
```

### 6. Open the App

Navigate to **http://localhost:5173**

1. Register a new account
2. Choose **Switch persona** to open one of the existing personas attached to your account
3. Start a text chat or open the orb-first **Voice chat** surface

## 🔑 Authentication Flow

```
┌──────────┐     POST /api/auth/register     ┌──────────┐
│  Register ├───────┬────────────────────────►│  Set JWT  │
└──────────┘       │   201 + user + cookie    │  Cookie    │
                    │                           └─────┬─────┘
┌──────────┐       │                                 │
│   Login   ├───────┘  POST /api/auth/login           │
└──────────┘                                          │
                                                      │
  Every subsequent request includes the cookie          │
  ┌──────────────────────────────────────────┐         │
  │  Cookie: token=eyJhbGci...              │◄────────┘
  └──────────────────────────────────────────┘
            │
            ▼
  ┌──────────────────┐
  │  requireAuth()    │  → 401 if missing/invalid
  │  middleware       │  → sets req.userId
  └──────────────────┘
```

- JWT stored in **HTTP-only cookie** (7-day expiry)
- Google Identity Services returns an ID token to the SPA; the backend verifies its signature,
  issuer, expiry, and `GOOGLE_CLIENT_ID` audience before resolving the stable Google `sub`.
- Password, Google-only, and honestly linked dual-provider accounts all receive the same cookie and
  canonical public user shape. Google sign-in stays visibly disabled if either deployment surface is
  unconfigured; password registration/login remains available.
- `SameSite=Lax` in dev, `Strict` in production
- Rate-limited: 5 auth attempts per 10 minutes, 10 non-generation API requests per 10 seconds, and
  the existing 20 chat generations per minute. Loading or switching history does not consume the
  chat-generation allowance.
- **Continue as guest** (login page) skips auth entirely — no token or session is created. Guests get a read-only preview (frozen sample transcript + public archetype browsing via `GET /api/personas/archetypes`); every write route still requires the `requireAuth` cookie above, so guest state grants no API access.

See [docs/api-reference.md](docs/api-reference.md) for full endpoint details.

## 💬 Chat Streaming Flow

```
User types message
       │
       ▼
POST /api/conversations/:id/messages/stream
  { message: "Hello!" }
       │
       ▼
┌─────────────────────────────────┐
│  chatService.handleChatStream() │
│                                 │
│  1. Load conversation + persona  │
│  2. Assemble 5-layer prompt     │
│  3. Append user message         │
│  4. Stream Gemini → OpenRouter  │
│  5. Append assistant message    │
└────────────┬────────────────────┘
             │
             ▼  SSE events:
  ┌──────────────────────────────┐
  │ data: {"type":"state","state":"thinking"}
  │                              │
  │ data: {"type":"state","state":"speaking"}
  │                              │
  │ data: {"type":"token","content":"Hello"}
  │ data: {"type":"token","content":"!"}
  │ data: {"type":"token","content":" How"} ...
  │                              │
  │ data: {"type":"state","state":"idle"}
  │ data: {"type":"done","messageId":"msg_123"}
  └──────────────────────────────┘
             │
             ▼
  Client: chatStore parses SSE
  → updates streamingContent
  → avatar state machine animates
  → appends final message
```

## 🧠 Memory

By default AI Bestie uses **session memory** — the last 20 messages are kept in the
conversation document and passed to the LLM as context.

**Long-term memory** is in beta behind the `memory` feature flag
(`server/src/services/memoryService.ts`). When a conversation has been quiet for
two minutes, one LLM call extracts lasting facts; the newest 30 are added to the
system prompt on later turns, and `/api/memories` lets the user list, edit,
delete or wipe them. Extraction quality is checked with
`npm run eval -w server -- --suite memory`. The earlier 3-layer
memory system (episodic summaries + semantic vector search) was removed because
its extraction worker was never wired up, so retrieval always returned empty.

## 🔊 Voice Replies (Fish Audio)

Voice replies are synthesized by the hosted **Fish Audio** API. Toggle the
explicit **Voice replies · On/Off** switch in the chat sidebar or header;
spoken replies stream sentence-by-sentence, and in voice chat the persona
greets you first.

Set `FISH_API_KEY` (from https://fish.audio) and, optionally, pick a voice by
copying the id from its `fish.audio/m/<id>` URL into `FISH_VOICE_ID`. The boot
log prints `TTS: Fish Audio (<model>) — voice replies ready`. With no key or
`TTS_ENABLED=false`, the `/api/tts` endpoint returns 503 and the client
**automatically falls back** to the browser's built-in `speechSynthesis` voice,
so voice replies keep working (just lower quality). See
[docs/deployment.md](docs/deployment.md#tts-setup-fish-audio) for every option.

### One voice, always

Sam speaks with exactly **one female voice** per session — the two engines are
never mixed mid-reply:

- **Server:** every chunk is synthesized with the one configured
  `FISH_VOICE_ID`.
- **Client:** the engine (neural vs browser) is chosen by the first chunk that
  actually produces audio and then **locked** for the session. A transient
  `/api/tts` failure mid-reply skips that sentence rather than speaking it in a
  different voice. The browser fallback picks a known female voice and never a
  male one.

Verify it end-to-end against a running server (drives the real client module):

```bash
TTS_TOKEN=<auth-jwt> npm run verify-voice -w server
# → PASS: exactly one voice (remote) for the whole reply
```

Unit coverage for the same guarantee lives in `client/src/utils/speech.test.ts`.


## 🎭 Persona System

See [docs/persona-system.md](docs/persona-system.md) for the full 5-layer prompt architecture.

| Archetype     | Voice                   | Trait Range                                      | Best For               |
| ------------- | ----------------------- | ------------------------------------------------ | ---------------------- |
| **Mentor**    | Wise, measured          | Direct 5-9, Warm 4-8, Deep 6-10                  | Growth, career advice  |
| **Friend**    | Casual, warm            | Warm 7-10, Direct 2-6, Depth 3-7                 | Emotional support, fun |

## 🧪 Available Scripts

| Script                                 | Description                                                              |
| -------------------------------------- | ------------------------------------------------------------------------ |
| `npm run dev`                          | Start server + client concurrently                                       |
| `npm run dev:server`                   | Start Express server (port 3001)                                         |
| `npm run dev:client`                   | Start Vite dev server (port 5173)                                        |
| `npm run build`                        | Build both server + client for production                                |
| `npm run lint`                         | Lint both workspaces                                                     |
| `npm run test`                         | Run tests in both workspaces                                             |
| `npm run seed`                         | Seed database with test data                                             |
| `npm run voice-report -w server`       | Join browser and server voice timings by turn; `--markdown` for a p50/p95 table |
| `npm run voice-bench -w server`        | Measure transcript → first audio against the real providers (uses API quota) |
| `npm run eval -w server`               | Run the real-LLM persona and memory eval suites                          |
| `npm run migrate:auth -w server`       | Idempotently backfill auth providers and create the Google subject index |

## 📋 Environment Variables

| Variable                        | Required | Description                                                                                                                                                                           |
| ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                          | No       | Server port (default: 3001)                                                                                                                                                           |
| `NODE_ENV`                      | No       | Environment (default: development)                                                                                                                                                    |
| `MONGODB_URI`                   | Yes      | MongoDB connection string                                                                                                                                                             |
| `JWT_SECRET`                    | Yes      | Secret for signing JWT tokens                                                                                                                                                         |
| `JWT_EXPIRES_IN`                | No       | Token expiry (default: 7d)                                                                                                                                                            |
| `GOOGLE_CLIENT_ID`              | No       | Public Google Web OAuth client ID used by the server as the ID-token audience. Must match the client value.                                                                           |
| `VITE_GOOGLE_CLIENT_ID`         | No       | The same public Web OAuth client ID, embedded into the Vite build for the GIS button. Not a secret.                                                                                   |
| `GEMINI_API_KEY`                | Yes*     | Gemini key — primary chat provider                                                                                                                                                    |
| `GEMINI_MODEL`                  | No       | Gemini model id (default: `gemini-3.8-flash`)                                                                                                                                         |
| `GEMINI_FALLBACK_MODELS`        | No       | Ordered, de-duplicated Gemini fallbacks (default: `gemini-3.7-flash,gemini-3.5-flash-lite`)                                                                                           |
| `OPENROUTER_API_KEY`            | Yes*     | OpenRouter key — fallback chat provider                                                                                                                                               |
| `OPENROUTER_MODEL`              | No       | OpenRouter model id (default: `google/gemma-4-31b-it:free`)                                                                                                                           |
| `OPENROUTER_FALLBACK_MODELS`    | No       | Ordered, de-duplicated OpenRouter fallbacks (default: `qwen/qwen3.8-27b:free,nvidia/nemotron-3-ultra-550b-a55b:free`)                                                                 |
| `TTS_ENABLED`                   | No       | Enable server voice replies (default: `true`). Without `FISH_API_KEY`, voice replies fall back to the browser voice.                                                                  |
| `FISH_API_KEY`                  | No       | Fish Audio API key for voice replies (TTS).                                                                                                                                           |
| `FISH_TTS_MODEL`                | No       | Fish Audio model (default: `s2.1-pro-free`).                                                                                                                                          |
| `FISH_VOICE_ID`                 | No       | Fish Audio voice id from a voice's `fish.audio/m/<id>` URL (`FISH_REFERENCE_ID` is the older name).                                                                                  |
| `FISH_TTS_SPEED`                | No       | Speaking rate 0.5-2.0 (default: Fish's 1).                                                                                                                                            |
| `FISH_TTS_LATENCY`              | No       | `low`, `balanced` or `normal` (default: Fish's `normal`).                                                                                                                             |
| `FISH_TTS_FORMAT`               | No       | `mp3` (default), `wav` or `opus`.                                                                                                                                                     |
| `TTS_MAX_CHARS`                 | No       | Max characters per TTS request (default: 1000)                                                                                                                                        |
| `CLIENT_URL`                    | No       | Frontend URL for CORS (default: http://localhost:5173)                                                                                                                                |

> *At least one of `GEMINI_API_KEY` or `OPENROUTER_API_KEY` is required for chat to work. Gemini is tried first; OpenRouter is the fallback.

## 👤 Author

Built by [Pragnesh Prajapati](https://www.pragneshprajapati.com/), a backend engineer building production voice agents and chatbots.

## 📄 License

Private — All rights reserved.
