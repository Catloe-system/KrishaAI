# Known Issues & Blockers

1. **Untracked files fail `tsc --noEmit` (preserved, not deleted):**
   - Leftover untracked files dated 2026-12-21..23 in the working tree (`src/agent/computerUseGoal/screenGrounding.ts`, `whatsappWebRecipe.ts`, `youtubeRecipe.ts`, `src/agent/planning/intentPlanner.ts`, `src/agent/routing/providers/executor.ts`) are not imported by any tracked file and reference types not present on `main` (`9723319`):
     - `ScreenElement`, `click_text`, `DriverCapabilities.clickText`, `Observation.elements`, `click.text` missing in `src/agent/computerUseGoal/computerUseTypes.ts`
     - `toolPreference`, `intent`, `reasoning`, `objectiveReasoning` missing in `src/agent/types.ts`
     - `opts.registry?.clearUnavailable(model)` argument mismatch in `src/agent/routing/providers/executor.ts:109`
   - Per safety/preservation rules, these files were left untouched pending owner review/integration from their source branch.
2. **Git not on default PATH:** `git.exe` is installed inside GitHub Desktop (`C:\Users\Expert\AppData\Local\GitHubDesktop\app-3.6.10\resources\app\git\cmd\git.exe`, version `2.56.0.windows.4`), not on the default shell `PATH`.
3. **Low free RAM on development device:** Inspiron 3593 reported ~1.61 GiB free physical RAM out of 7.77 GiB total at audit start (2026-12-23). Avoid running simultaneous Vite builds, heavyweight local models, and browsers; `runtimeConfig.ts` automatically selects `eco`.
4. **Dec 21 tray launch warning (`windows/tray.log`):** Most recent entry `[2026-12-21T16:29:18] Krisha window did not appear within 20 s` after starting server PID `20800`. Needs live desktop verification of `Krisha.bat`.
5. **Unverified runtime areas (preserved from `RELIABILITY-ACCEPTANCE-REPORT.md`):** Real Windows desktop mouse/keyboard automation, real WhatsApp Desktop send flow, live microphone wake-word capture/audio quality, Hindi/Hinglish voice benchmark recordings, and transparent WPF overlay visual capture across Chrome/Explorer/editor.
6. **External connectors unimplemented:** Gmail, Google Calendar, Google Drive, Google Sheets, GitHub, YouTube Studio, vidIQ, and independent cloud worker require owner OAuth/provisioning and remain honestly marked `not_implemented`/`disabled`.
7. **Missing canonical `10-PHASE_CAMPAIGN_ROADMAP.md` file:** Search across repo did not find a file matching that name; existing `ARCHITECTURE.md` and reports remain the historical roadmap references.
8. **Spreadsheet formula engine absent:** `officeCore.ts` reads back stored formula strings when no cached result exists rather than calculating formulas.
9. **Stray zero-byte/artifact filenames in repo root** (`$null`, `({`, `console.log('`, `node`, `s.taskId`, `s.toolName+'`, `rb.executeRollback({`, `sys.fsCreate(path.join(fsRoots`, `-p/`): preexisting clutter from earlier shell commands; left untouched to avoid deleting anything unexpectedly.
10. **`scripts/test-reliability-acceptance.ts` stays open after printing summary:** All 59 checks pass (`0 failed, 3 unverified`), then an active handle keeps Node open until terminated.
11. **Vite browser-external warning on `src/agent/learning/learningStore.ts`:** Imports `node:fs`/`node:path` in browser bundle graph (preexisting; `vite build` succeeds, worth splitting Node storage adapter cleanly later).
12. **Residual esbuild warning on `src/agent/spf/outboundGuard.ts:29`:** `import.meta` fallback triggers a harmless CJS warning at build time, while runtime uses global `require` and `node dist/server.cjs` boots and passes live probes cleanly.
