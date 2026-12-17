# Krisha Reliability Acceptance Report

Date: 2026-12-17
Scope: reliability strengthening of existing features only. No new features, no duplicate systems. Existing permissions, emergency stop, audit chain and safety gates were preserved.

## Test suites and labels

| Suite | Command | Label |
|---|---|---|
| Deterministic acceptance suite | `npx tsx scripts/test-reliability-acceptance.ts` | `MOCKED`, `REAL-FILE-IO` (temp folder), `STATIC`, `UNVERIFIED` |
| Real-machine suite | `npx tsx scripts/real-machine-reliability.ts` | `REAL-MACHINE` (spawned local server, isolated port/temp roots, real disk/HTTP) |

Result:
- Acceptance suite: **59 passed, 0 failed, 4 unverified** (`ACC_EXIT=0`)
- Real-machine suite: **10 passed, 0 failed** (`REAL_EXIT=0`)
- Typecheck: `npx tsc --noEmit` → **exit 0**
- Supporting existing tests: `scripts/test-two-command-session.ts` (82 assertions), `scripts/test-observation-phase13.ts` (91 passed), `scripts/test-office-intents.ts` (12/12), `src/agent/computerUseGoal/test-computer-use.ts` (61 checks) → **all exit 0**

Real desktop/browser/microphone/WhatsApp runs were not performed (they would disturb the user's desktop or send real messages). Those items are marked **UNVERIFIED**, not passed.

## Defects found and fixed (with regression coverage)

1. **WhatsApp create-and-send dropped the creation step / greedy file name** — `src/agent/planner.ts`: `extractWhatsAppExistingFileRequest` now ignores creation requests; creation plan is `filesystem.create → filesystem.open_file → filesystem.read → whatsapp.send_file`. Regression: acceptance suite "create-file-and-send WhatsApp plan keeps the create step", "parsing: exact recipient, filename with spaces, exact message content", "existing-file send remains supported".
2. **Multi-step screen action routing split keyboard clauses** — `src/agent/planner.ts` `isComputerAchieveRequest` accepts keyboard clauses inside a screen sequence. Regression: "routing: screen goal / compound screen actions → single computer.achieve step".
3. **Voice session stayed outside `PROCESSING_RESPONSE` while a reply was in flight** — `src/utils/voiceSessionController.ts` calls `beginProcessing(turnId)` after command acceptance / live follow-up. Regression: "fragmented speech joining + silence-based submission…", legacy `test-two-command-session.ts`.
4. **TXT creation verification accepted an unverified write** — `src/agent/system/systemServices.ts` re-reads string content and reports `verified:false`, `uncertain:true` on mismatch. Regression: "content verification: a mismatched read-back is reported as unverified".
5. **Spreadsheet/presentation writes were not reopened and checked** — `officeCore.ts` now reopens spreadsheets (sheet names, every stored cell value/formula) and presentations (JSZip re-open, slide count, titles/bullets); `package.json` declares `jszip`. Regression: PowerPoint and Spreadsheet reopen checks (both `REAL-FILE-IO` and `REAL-MACHINE`).
6. **Spreadsheet API read returned `"[object Object]"` for formula cells** — `officeCore.ts` `cellToPrimitive` now returns the formula text (`=B2*C2`) when no cached result exists. Found by real-machine test; regression: acceptance "read back via API: … formula text" and real-machine "read back .xlsx via server".

## Feature-by-feature acceptance

A feature is ACCEPTED only when all mandatory criteria pass. Features with UNVERIFIED items are listed as **ACCEPTED (with UNVERIFIED items)**.

### 1. Computer control — ACCEPTED
Test label: `MOCKED` (`SimDesktop` + `FakeClock`); real desktop run **UNVERIFIED**.
- Normal: open Calculator, type `1+1`, Enter, final screen display `2`, `verified=true`. **PASS**
- Focus change (`stealFocus:'once'`): goal succeeds, `stray=0` (no input into wrong window). **PASS**
- Missed keystrokes (`dropChars.count=2`): recovered, display `2`. **PASS**
- Delayed response (`launchDelayMs:2500`): goal succeeds and is verified. **PASS**
- Timeout/budget (`maxSteps:3`, endless wait): `budget_exhausted`, `verified=false`. **PASS**
- Unavailable screen capture: `failed`, honest "could not capture" message, `verified=false`. **PASS**
- UNVERIFIED: real Windows desktop focus/launch/keystroke timing on the user's machine (not run to avoid taking over the desktop).

### 2. Screen observation — ACCEPTED
Test label: `MOCKED`.
- Schema valid (`analyze:'local'`): returns `stateId`, `texts` containing `Save`, active window. **PASS**
- Schema invalid (bad enum, wrong type, unknown key): all `invalid_input`. **PASS**
- Permission denied: `permission_denied`. **PASS**
- Unavailable capture: `execution_error`, `retryable=true`. **PASS**
- Transient failure then recovery: first `capture_failed`, next state has window/text evidence. **PASS**
- Hanging capture with timeout: `timeout`, `retryable=true`. **PASS**
- UNVERIFIED: real screen capture/screenshot timing on the physical display.

### 3. Task planning and execution — ACCEPTED
Test label: `MOCKED`.
- Routing: TXT (`filesystem.create → filesystem.read → chat.report`), spreadsheet (`spreadsheet.create/read`), presentation (`presentation.generate/create`), WhatsApp create+send, screen goals → single `computer.achieve`. **PASS**
- Multi-step completion: two tools ran in order, task `completed`. **PASS**
- Retry limit: always-failing retryable tool stopped at `maxAttemptsPerStep=2`, task `failed` with failure report. **PASS**
- Non-retryable failure (`permission_denied`): executed once, not retried. **PASS**
- Planner loop prevention: repeating no-effect action stopped by `maxSameAction` with bounded decisions and failure. **PASS**
- Honest failure: `done` claim with zero actions rejected (`failed`, `verified=false`, `actions=0`). **PASS**

### 4. TXT creation — ACCEPTED
Test labels: `MOCKED` + `REAL-MACHINE`.
- Planner extraction preserves names with spaces and exact content. **PASS** (`MOCKED`)
- Create exact name `meeting notes.txt` + exact multiline content; read back exact; backend file present; `verified=true`. **PASS** (`MOCKED`)
- Overwrite protection refuses existing file. **PASS** (`MOCKED`)
- Corrupted read-back → `verified=false`, `uncertain=true` with honest note. **PASS** (`MOCKED`)
- Permission gate refuses without `filesystem.write`. **PASS** (`MOCKED`)
- Real HTTP server: create `quarterly report notes.txt` with spaces + multiline content; disk bytes exact; `/api/fs/read` returns exact content (`size=55`); survives restart and re-reads exact. **PASS** (`REAL-MACHINE`)

### 5. PowerPoint generation — ACCEPTED
Test labels: `REAL-FILE-IO` (temp folder) + `REAL-MACHINE`.
- Create 3-slide `.pptx`: kind/path/extension correct, file exists, bytes > 1000, `verified=true` ("Re-opened: 3 slides with requested text present"). **PASS**
- Reopen ZIP: exactly 3 `ppt/slides/slideN.xml` parts; every title and bullet found in `<a:t>`. **PASS**
- Boundaries: overwrite refused; `overwrite:true` replaces and verifies 2 slides; zero slides refused ("at least one slide"). **PASS**
- Real server endpoint create: verified, 3 slides, 57,485 bytes. **PASS** (`REAL-MACHINE`)
- UNVERIFIED: visual appearance/rendering in Microsoft PowerPoint or another slideshow viewer (no Office UI interaction).

### 6. Spreadsheet generation — ACCEPTED
Test labels: `REAL-FILE-IO` + `REAL-MACHINE`.
- Create `.xlsx` with sheets `Budget,Notes`; values, numeric cells, and stored formula `D2=B2*C2`, `D3=B3*C3` confirmed with independent ExcelJS reopen; `verified=true`. **PASS**
- Read API: 2 sheets, 3 rows, values correct, formula cells read as `=B2*C2` / `=B3*C3` (regression for `"[object Object]"`). **PASS**
- Edit API: `set_cells` (`A4=Pencil`, `B4=10`), `append_rows` (formula `=B5*C5`), `add_sheet` (`Summary`) all verified and confirmed by reopen/read-back. **PASS**
- Boundaries: overwrite refused; forbidden sheet name `Bad/Name` refused. **PASS**
- Real server: create/read/edit all pass with formula readback `=B2*C2` and `=B5*C5`; file persists across restart. **PASS** (`REAL-MACHINE`)
- Note: there is no formula calculation engine; formula cells with no cached result read back as formula text, not computed numbers.

### 7. WhatsApp automation — ACCEPTED (with UNVERIFIED items)
Test label: `MOCKED` (fake ComputerDriver + scripted vision).
- Parsing: recipient `Alex`, file `hello world.txt`, content `Hi Alex`; creation request not mistaken for existing-file send. **PASS**
- Plan: `filesystem.create → filesystem.open_file → filesystem.read → whatsapp.send_file` (single send step). **PASS**
- Existing-file send still supported without create step. **PASS**
- Send-once with evidence: success only after one click action and evidence quote present on fresh screen; `verified=true`, send actions = 1. **PASS**
- Done-with-no-action: rejected, `success=false`, `verified=false`, sends = 0. **PASS**
- False evidence quote: rejected, `verified=false`. **PASS**
- Invalid input (empty recipient): `invalid_input`, driver untouched. **PASS**
- UNVERIFIED: real WhatsApp Desktop named-chat identity, actual attachment selection, and visible send confirmation. Not run because it would send a real message from the user's account.

### 8. Voice and wake-word — ACCEPTED (with UNVERIFIED items)
Test label: `MOCKED` + `STATIC`.
- Wake detection: leading "Krisha" wakes once; duplicate within cooldown blocked; mid-sentence "Krisha" ignored; new wake after cooldown works. **PASS**
- Fragmented speech joining + silence endpoint: `"turn on"` + `"the lights"` → one submission `"turn on the lights"`; state `PROCESSING_RESPONSE`. **PASS**
- One-request-per-wake: default `DEFAULT_WAKE_SESSION_COMMANDS=1`; inline command sent once; session closes after reply; extra utterance ignored; next wake opens a fresh request. **PASS**
- Echo guard: playback speech and echo-tail utterance ignored; `isSpeakerEcho` true. **PASS**
- Recognition error recovery: `network` error classified `audio_service_unavailable`, listener restarts within ~550 ms, status `listening`. **PASS**
- Chime + visual wiring: `App.tsx` `handleWakeWordDetected` calls `playWakeChime()` and `setWakeWordDetectedAlert(true)`. **PASS** (`STATIC` only)
- UNVERIFIED: audible wake chime and visible wake cue at runtime (needs real browser UI/audio).
- UNVERIFIED: real microphone wake-word capture and browser SpeechRecognition recognition quality.

### 9. Cursor behavior — ACCEPTED (with UNVERIFIED items)
Test label: `MOCKED` + `REAL-FILE-IO`.
- Pointer move to `(321,123)`: final coordinates exact, `verified=true`, backend action recorded. **PASS**
- Movement mismatch (backend offsets cursor): honest `verified=false` with note "Cursor reported at (500, 500) instead of the intended (100, 200)". **PASS**
- Invalid coordinates (NaN / out-of-bounds / empty): rejected as `invalid_coordinates`, backend untouched. **PASS**
- Cleanup: cancelled click performs no action; timeout failure leaves no stuck state, next move verifies. **PASS**
- Tool schema/permission: `computer.get_cursor` works; `computer.move_cursor` denied without `mouse.control`. **PASS**
- Asset exists: `public/cursors/krisha-neon.cur` (16,958 bytes). **PASS**
- UNVERIFIED: visible custom cursor behavior and restoration to the normal cursor. The `.cur` asset exists but is not referenced by `src/index.css`, `index.html`, or `src/App.tsx`; the custom cursor is not implemented, so runtime cursor replacement/restoration cannot be verified.

### 10. Runtime/server management — ACCEPTED
Test labels: `MOCKED` (fake clock/scheduler/fetch) + `REAL-MACHINE`.
- Startup: initial probe delay 0; `server_ok` carries `uptimeMs`; next beat 60,000 ms. **PASS** (`MOCKED`)
- Health retry: one missed probe is transient, stays available, rechecks in 5,000 ms; second failure emits `server_lost(2)`, marks unavailable, backoff 60,000 ms. **PASS** (`MOCKED`)
- Outage reporting: continued failures do not duplicate `server_lost`; backoff grows (observed 300,000 ms), bounded. **PASS** (`MOCKED`)
- Recovery: `server_restored` with downtime 35,000 ms, failures reset, cadence returns to 60,000 ms. **PASS** (`MOCKED`)
- HTTP 500 health response counts as failure and never emits `server_ok`. **PASS** (`MOCKED`)
- Sleep/resume: large timer drift emits `system_resumed` with `detection='timer_drift'`. **PASS** (`MOCKED`)
- Real server: health reports `status=ok` and runtime pid/startedAt/uptimeMs; after process stop health is unreachable (outage observed); restart yields new pid (`12528 → 6984`) and new startedAt; TXT/spreadsheet data survives restart. **PASS** (`REAL-MACHINE`)

## Remaining failures / known non-acceptance items

- No failures in the two acceptance suites after fixes.
- **UNVERIFIED (5 areas)** listed above: real desktop computer control, real WhatsApp Desktop send flow, runtime wake chime/visual cue, real microphone wake-word capture, and visible custom cursor/restoration.
- Legacy phase test scripts known to be drifted and failing before this work (`test-mouse-phase5`, `test-computeruse-phase7`, `test-planning-phase16`, `test-background-runtime`) were not rewritten and are **not claimed as passing**; they are not part of this acceptance result.
- There is no spreadsheet calculation engine; formulas read back as formula text unless the workbook already contains a cached result.
