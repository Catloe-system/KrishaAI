# STATUS — Krisha-AI

Updated: 2026-12-23 (branch `main`, base commit `9723319` + uncommitted foundation slice; all preexisting untracked files preserved).

## Current State

- **Build & Runtime:** `npm run build` exits `0`; **both** `tsx server.ts` and production `node dist/server.cjs` boot cleanly and pass isolated live HTTP probes (`HEALTH=200`, `CONFIG=200`, `RESOURCES=200`, `VOICE_BRIDGE=200`, `CONNECTORS=200`, `secretLeak=false`).
- **Security Hardening Verified:**
  - `src/server/localOnlyGuard.ts` is now actively mounted on loopback binds (`BAD_HOST=403`, `BAD_ORIGIN=403`, `BAD_SITE=403`, `NULL_ORIGIN=403`).
  - `src/agent/spf/spfTypes.ts` includes `'websocket'` (strict fail-closed policy preserved).
  - `scripts/test-spf-security-acceptance.ts`: **67 passed, 0 failed**.
- **Master-Spec Foundation Slice Implemented & Verified:**
  - `src/server/runtimeConfig.ts` (central config, `INR 0` default budget, `eco` auto-profile on Inspiron i3/8 GB, `shutdownAfterRun: false` lock, zero-secret redaction).
  - `src/server/voiceBridgeClient.ts` (opt-in loopback-only HTTP client for independent sibling `Krix-Voice-Bridge`; original audio fallback).
  - `src/agent/connectors/connectorRegistry.ts` (honest 14-connector status registry; zero mocked OAuth connections).
  - `src/index.css` & `src/components/KrixAvatar3D.tsx` (`prefers-reduced-motion` support + opt-in `.krisha-cursor` utility referencing existing `/cursors/krisha-neon.cur`).
  - `scripts/test-master-spec-foundation.ts`: **10 passed, 0 failed**.
- **Typecheck:** `0` errors in all tracked and newly added files; `36` preexisting errors strictly inside untouched untracked files (`screenGrounding.ts`, `whatsappWebRecipe.ts`, `youtubeRecipe.ts`, `intentPlanner.ts`, `routing/providers/executor.ts`).

## Exact Next Actions

1. Review and either complete or archive the untracked Dec 21–23 files (`src/agent/computerUseGoal/*Recipe.ts`, `screenGrounding.ts`, `intentPlanner.ts`, `routing/providers/*`) so `tsc --noEmit` reaches 0 total errors.
2. Live Windows visual/runtime verification: check `Krisha.bat` window launch timing (Dec 21 tray log 20 s timeout), capture transparent `krisha-chibi.ps1` overlay across Chrome/Explorer/editor, and visually audit `KrixAvatar3D` gestures (`wave`, `clap`, `facepalm`, `bow`, `thinking`, `listening`).
3. Voice evaluation: start sibling `Krix-Voice-Bridge` if desired, record English/Hindi/Hinglish samples, measure barge-in/first-audio latency, and obtain owner approval for permanent voice selection.
4. Wire `Control Center` UI controls (or `SettingsModal.tsx` tab) to `/api/runtime/config`, `/api/runtime/resources`, `/api/connectors/status`, and `/api/voice/bridge/status`.
5. Implement real owner-authorized OAuth connectors incrementally (GitHub read-only first, then Gmail drafts / Calendar / Drive / Sheets) without exceeding `INR 0`.
6. Split `node:fs`/`node:path` out of the browser bundle path in `src/agent/learning/learningStore.ts` and close the lingering timer/handle at the end of `scripts/test-reliability-acceptance.ts`.
