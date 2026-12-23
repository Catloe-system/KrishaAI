# KRISHA Capability Map

Maps consolidated master-spec domains (A-J) and acceptance tests (AT-01..AT-19) to actual `Krisha-AI` files and verified status. No global completion percentage is claimed.

Status legend: `Not Started` | `In Development` | `Prototype` | `Implemented` | `Functionally Verified` | `Blocked` | `Requires Authorization`.

## Capability Groups (A-J)

| Group | Domain | Existing Krisha Files | Status | Evidence & Remaining Gaps |
|---|---|---|---|---|
| A | Audit & Baseline | `ARCHITECTURE.md`, `README.md`, `RELIABILITY-ACCEPTANCE-REPORT.md`, `PROJECT_SPEC.md`, `DECISIONS.md`, `KNOWN_ISSUES.md`, `THIRD_PARTY_LICENSES.md` | Functionally Verified | Live hardware, git state (`9723319`), untracked files, references, and sibling `Krix-Voice-Bridge` API audited 2026-12-23. Note: no canonical `10-PHASE_CAMPAIGN_ROADMAP.md` file was found inside the repo; existing docs preserved without inventing a competing roadmap. |
| B | Intelligence Foundation | `src/agent/agentCore.ts`, `src/agent/planner.ts`, `src/agent/toolRegistry.ts`, `src/agent/toolSelector.ts`, `src/agent/memory/`, `src/agent/knowledge/`, `src/agent/learning/`, `src/agent/skills/`, `src/agent/routing/`, `src/agent/identity/`, `src/agent/safety/`, `src/agent/spf/`, `src/server/runtimeConfig.ts` | Implemented | Strong modular core already present; central validated runtime config + hardware eco profiling + SPF `'websocket'` transport type fix added 2026-12-23. Tracked untracked modules (`intentPlanner.ts`, `routing/providers/*`) remain unintegrated in working tree. |
| C | Desktop & Avatar Experience | `windows/krisha-tray.ps1`, `windows/krisha-chibi.ps1`, `src/components/KrixAvatar3D.tsx`, `src/components/KrishaAvatar.tsx`, `public/model/Krix3.vrm`, `public/model/Krix4.vrm`, `public/cursors/krisha-neon.cur`, `src/index.css` | Implemented | Genuine always-on-top transparent WPF chibi overlay exists (`windows/krisha-chibi.ps1`); Three.js + `@pixiv/three-vrm` 3D avatar wired to `isLoading` (thinking), `isVoiceListening` (attentive), `isSpeaking` (lip sync), and gestures. Added `prefers-reduced-motion` support (`src/index.css`, `KrixAvatar3D.tsx`) and opt-in `.krisha-cursor` utility. Runtime visual verification over Chrome/Explorer/editor still pending. |
| D | Voice | `src/utils/audio.ts`, `src/utils/wakeWordListener.ts`, `src/utils/voiceSessionController.ts`, `src/utils/conversationTurnManager.ts`, `server.ts` (`/api/tts`, `/api/audio/transcribe`), `src/server/voiceBridgeClient.ts` | Implemented | Gemini TTS waterfall + Web Speech fallback + wake word + echo guard + session controller exist. Added opt-in loopback-only `voiceBridgeClient.ts` for sibling `Krix-Voice-Bridge` (`/health`, `/voices`, `/convert`) while keeping it hard-independent. Gemini Live duplex audio, openWakeWord/Silero/local STT, and Hindi/Hinglish recorded benchmarks remain pending. |
| E | Computer Use | `src/agent/vision/`, `src/agent/computer/`, `src/agent/computerUse/`, `src/agent/computerUseGoal/`, `src/agent/computerAchieve/`, `src/agent/browser/`, `browserCdp.ts`, `officeCore.ts` | Implemented | Closed-loop `computer.achieve`, UIA snapshot, OCR/SPF visual inspection, mouse/keyboard workers, CDP browser agent, and Office tools exist. Mocked/real-file tests cover core paths; live desktop control & WhatsApp send remain unverified by policy (desktop disruption/external send). Untracked recipes (`chromeRecipe`, `youtubeRecipe`, `whatsappWebRecipe`, `screenGrounding`) have type mismatches vs tracked `computerUseTypes.ts`. |
| F | Project & Service Ecosystem | `src/agent/projects/`, `src/agent/connectors/connectorRegistry.ts`, `server.ts` (`/api/connectors/status`) | In Development | Local read-only project awareness exists; truthful connector status registry added 2026-12-23. Authenticated Gmail, Google Calendar, Google Drive, Google Sheets, GitHub, YouTube Studio, and vidIQ connectors are `not_implemented` and require OAuth/owner approval. |
| G | Proactive Management | `src/agent/proactive/`, `src/agent/initiation/`, `src/agent/reminders/`, `src/agent/goals/`, `src/agent/research/`, `src/utils/habitStorage.ts` | Implemented | Persistent scheduler, event triggers, boot-resume, reminders (IANA tz), goal continuity, and local web research exist. Configurable discipline/focus policies and dependency/deadline risk prediction need dedicated wiring and UI controls. |
| H | Cloud & Mobile | `public/manifest.webmanifest`, `public/sw.js` | Prototype | PWA manifest and service worker exist locally. No separate authenticated cloud host, remote job queue, or mobile companion sync backend is deployed (`cloudWorkerEnabled: false`). |
| I | Advanced Intelligence | `krisha-specialists/`, `src/agent/capabilities/`, `src/components/globe/`, `src/components/arcade/` (11 games) | Implemented | Specialist catalog, 3D Earth/globe view, and 11 arcade games already exist in repo. Workflow/tool auto-discovery with versioned rollback and visual intelligence schema cards for people/products/sponsors are partial/future work. |
| J | Hardening & Release | `serverSafety.ts`, `src/server/localOnlyGuard.ts`, `src/server/runtimeShutdown.ts`, `krisha-recovery.ts`, `integrityMonitor.ts`, `rollbackCore.ts`, `quarantineCore.ts`, `lpvCore.ts`, `lpvDpapi.ts`, `Krisha.bat`, `windows/install-autostart.ps1` | Implemented | Strong security/safety stack (E5 M1-F, SPF EP-1..16, DPAPI LPV, containment, recovery pipe, single-instance port lock). Full installer, extended soak test, and live UI visual audit remain pending. |

## Acceptance Matrix (AT-01 .. AT-19)

| ID | Test Area | Current Status | Notes / Verification |
|---|---|---|---|
| AT-01 | Startup | Implemented (unverified live autostart) | `Krisha.bat` / `krisha-tray.ps1` + `/api/health`; Dec 21 tray log showed window wait timeout (see `KNOWN_ISSUES.md`). |
| AT-02 | Hands-Free | Prototype / Unverified | Mocked wake/session pipeline tested in prior reports; real mic/noise test not executed. |
| AT-03 | Transparency | Implemented / Unverified visually | `windows/krisha-chibi.ps1` uses WPF `AllowsTransparency="True"`; multi-app/DPI/click-through capture not yet run. |
| AT-04 | Visual Intelligence | Not Started | Globe/cards exist for apps/files/maps/web; generic sourced person/product/sponsor card schemas pending. |
| AT-05 | Voice | Implemented (unverified audio quality) | English/Hindi/Hinglish recordings, barge-in latency benchmarks, and permanent voice approval pending. |
| AT-06 | Routing & Budget | Implemented / Partially Verified | `runtimeConfig.ts` enforces `INR 0` default and `eco` profile; `ModelRouter` + cooldowns exist. |
| AT-07 | Control | Implemented (mocked verified) | `SimDesktop` tests pass in prior reports; real Windows desktop mouse/keyboard flow unverified to avoid disrupting owner desktop. |
| AT-08 | Memory | Implemented (unit verified) | `src/agent/memory/` supports remember/recall/update/forget/conflicts; inspect/export UI backup exists in `SettingsModal.tsx`. |
| AT-09 | Project Continuity | In Development | Local `src/agent/projects/` read-only scanner exists; authenticated GitHub/Gmail draft integration not implemented. |
| AT-10 | Focus Support | Prototype | `disciplineMode` defaults to `disabled` in `runtimeConfig.ts`; reversible focus interventions not yet wired to UI/policy engine. |
| AT-11 | Avatar / Visual Identity | Implemented (code verified) | VRM thinking/listening/speaking/emote state machine + `prefers-reduced-motion` dampening verified statically; visual pose audit pending. |
| AT-12 | Sound / Motion | Prototype | CSS/avatar reduced-motion added; unified audiovisual timeline and full sound register pending. |
| AT-13 | Cloud / Mobile | Not Started (separate host absent) | Local PWA manifest/SW exist; remote host requires owner provisioning. |
| AT-14 | Integrations | Requires Authorization | Honest status endpoint `/api/connectors/status` wired; OAuth connectors unimplemented. |
| AT-15 | Security | Implemented / Verified (unit + SPF) | SPF `'websocket'` transport fixed and tested fail-closed; E5 `localOnlyGuard` + secret-free `/api/runtime/config` verified. |
| AT-16 | Recovery | Implemented / Partially Verified | Watchdog/server restart tests verified in `RELIABILITY-ACCEPTANCE-REPORT.md`; full network-drop soak pending. |
| AT-17 | Performance | Partially Verified | Live host resources probed via `sampleHostResources`; full idle/active/gaming/editing benchmarks pending. |
| AT-18 | Stability | Not Started (soak pending) | No multi-hour soak executed in this run. |
| AT-19 | Packaging | Implemented (build check) | `Krisha.bat`, `Krisha-Chibi.bat`, `npm run build` (`vite build` + `esbuild server.ts`). Clean-machine installer pending. |
