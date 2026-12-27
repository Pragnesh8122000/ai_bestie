# Repo Review Findings — Tracker

Recruiter-style review of the public repo, 2026-10-12. Check items off as they land.
Priority: **P1** = fix first (visible to every visitor), **P2** = should fix, **P3** = polish.

## First impression (GitHub landing)

- [ ] **P1 — Live demo link.** No hosted demo. `vercel.json` exists; deploy, link at top of README, and add a
      30–60s screen recording of a voice call (static screenshots cannot show the voice experience).
- [ ] **P1 — GitHub repo metadata.** No description, topics, or homepage set. Repo name `ai_bestie` vs package
      name `ai-bestie` — pick one.
- [ ] **P1 — License contradiction.** README says "Private — All rights reserved" but the repo is public. Choose
      MIT (or similar) or state "source-available for portfolio review".
- [ ] **P2 — CI.** No `.github/workflows`, despite ~398 tests. Add an Actions job for `npm run lint`, `npm test`,
      `npm run build`, plus a status badge in the README.
- [ ] **P2 — README accuracy.**
  - [ ] `git clone <repo-url>` placeholder in Quick Start.
  - [ ] "5-Trait Personality Sliders" advertised, but no slider UI ships (persona creation is disabled).
  - [ ] Project-structure tree is stale (missing `ImmersiveVoiceMode`, `ConversationList`, `tts.ts`,
        `voiceCapture.ts`, `ttsQueue.ts`, `routes/transcriptions.ts`, …).
  - [ ] Prerequisite says Node 20+; Node 20 is being deprecated — bump to 22/24.
- [ ] **P2 — README length.** ~520 lines mixing pitch with ops detail (Kokoro speaker ids, Render RAM notes).
      Move deep sections into `docs/`, keep README to pitch → screens → quick start → architecture.
- [ ] **P2 — "Hard problems solved" section.** Strongest engineering is buried in `AGENTS.md`: barge-in with echo
      filtering, adaptive end-of-speech detection, benchmarked TTS chunker, TTS queue backpressure
      (503 + `Retry-After`), stale-stream isolation. Surface 5 bullets in the README.

## Repo hygiene

- [ ] **P1 — Unrelated staged file.** `server/src/asyn-short-pdf.html` (Node.js promises notes) has nothing to do
      with the project — move it out of the repo.
- [ ] **P2 — Committed build artifacts.** `client/tsconfig.tsbuildinfo`, `client/tsconfig.node.tsbuildinfo`,
      `client/vite.config.js`, `client/vite.config.d.ts` — `git rm --cached` and add to `.gitignore`.
- [ ] **P2 — Stale / AI-transcript docs.** `audit/audit.md` opens with "Here's the synthesized report from all 7
      agents" and lists Critical security issues that are already fixed (prod `JWT_SECRET` guard, `trust proxy`,
      `apiRateLimiter` mounted) — reads as "app is insecure". Archive or delete it, plus `docs/plan1.md`,
      `docs/plan2.md`, `docs/last-implementation.md`.
- [ ] **P3 — Git history / branches.** Two "first commit" commits; ~17 stale remote branches — prune merged ones.
- [ ] **P3 — Favicon & social preview.** `client/index.html` points at `/vite.svg` but there is no `client/public/`
      (404). Add an orb favicon and an Open Graph image for link previews.
- [ ] **P3 — `server/logs/`** (voice-metrics `.jsonl`) shows as untracked — add `server/logs/` to `.gitignore`.

## Product / UX bugs (found while capturing screenshots)

- [ ] **P1 — Mobile chat horizontal overflow.** Page measures 502px wide at 360/390/430px viewports and 738px at
      640px; Sign out and Send buttons are cut off on phones.
      Cause: main column `client/src/pages/ChatPage.tsx:219` (`flex flex-1 flex-col`) lacks `min-w-0`, and the
      header action cluster is `shrink-0` (Voice chat + Switch persona + Sign out ≈ 470px).
      Fix: add `min-w-0`; collapse Sign out into an icon or move it into the drawer below `sm`.
- [ ] **P1 — Avatar initials don't match persona name.** Initials are baked into the SVGs
      (`server/public/avatars/*.svg`), so seed persona "Atlas" on `mentor-male-01` shows "M" (Marcus).
      Fix: render initials from `persona.name` instead of a fixed letter.
- [ ] **P2 — Voice mode has no visible state.** "Listening / Thinking / Speaking" exists only as `sr-only` text in
      `client/src/components/ImmersiveVoiceMode.tsx`; persona name is not shown either. Add a small caption under
      the orb.
- [ ] **P3 — Streaming reply unlabeled in voice transcript.** The in-progress reply renders without the persona
      name label until the stream completes.
- [ ] **P3 — Guest preview composer truncated on mobile.** Placeholder "Log in to chat with your bestie" is cut
      off at 390px.
