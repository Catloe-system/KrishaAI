# KRISHA — POST-REPAIR IMPLEMENTATION HANDOFF

**Date:** 2026-12-25
**Scope:** Desktop capture, OCR, live computer-use verification, corrective learning, security acceptance.
**Method:** Static reading of the current working tree, cross-checked against `KRISHA_REPAIR_COMPLETION_REPORT.md`, the earlier intelligence audit and the recorded synthetic test output. One earlier planner probe (deleted temp script) is cited as historical evidence. **No live desktop action, no capture, no dependency install, no store write, and no Git mutation was performed in this pass.**
**Repository state at investigation:** branch `main`, HEAD `3702fa4`, 47 modified tracked files and 21 untracked entries preserved unchanged. The only new file is this report.

Evidence labels used below: **CONFIRMED** = read directly in code; **PARTIALLY CONFIRMED** = code path read, one hop not executed; **LIKELY** = code implies the behaviour, not executed; **UNVERIFIED** = cannot be established without a live Windows run; **NOT IMPLEMENTED** = no code exists.

---

## A. CURRENT ARCHITECTURE (exact runtime paths)

### A.1 There are four separate screen paths, not one

| # | Entry point | Capture | Text extraction | Cloud egress | Reaches chat? |
|---|---|---|---|---|---|
| 1 | Chat text "read / look at my screen" → `src/App.tsx` `handleReadScreen()` (L1313), triggered by `isScreenReadCommand` (L2384–2391) | `BrowserCaptureSource` via `ScreenObserver.getCurrentState()` (App L1341) | `LocalPixelVisionProvider` + **on-device OCR** through `POST /api/screen/understand` (App L1348–1390) | Only if `settings.offlineVision === false` (then `analyze:'cloud'` → `GeminiVisionProvider` → `/api/vision/analyze`) | Yes — appended to the conversation as a screen-vision message (App L1400–1430) |
| 2 | Agent tool `screen.observe` (`src/agent/vision/screenTools.ts` `execute`) | Same `BrowserCaptureSource`; `ScreenObserver` constructed in `src/agent/bridge.ts` L321–327 | `analyze` defaults to `'auto'`; `ScreenObserver` has `offlineVision` default **true** (constructor), so every request is downgraded to `LocalPixelVisionProvider`, which **cannot OCR** | Never in the default configuration | Only as the tool result/task summary |
| 3 | Live perception `LiveScreenWatcher` + `ScreenUnderstandingService` (`bridge.ts` L334–340) | `captureAnalysis()` (240 px RGBA probe) | OCR via `/api/screen/understand` on trigger | Never (OCR is local) | Only through `liveTools` / ambient glance |
| 4 | `computer.achieve` goal runner (`bridge.ts` L620–640) | `captureSource.captureIfShared()` — **the already-open share only** | UI Automation names via `POST /api/computer/uia-snapshot`; screenshot only if a share exists | One model call per step to `/api/computer/vision` | Through the tool result |

### A.2 Which capture source the running application uses

- `src/agent/bridge.ts` L321: `const captureSource = new BrowserCaptureSource();` — one instance, shared by the observer, the live watcher, the understanding service and the goal runner. There is no other live capture source in the product path.
- `src/agent/vision/browserCapture.ts`:
  - `ensureStream()` calls `navigator.mediaDevices.getDisplayMedia({video:{frameRate:1}, audio:false})`. The picker lets the **user** choose an entire screen, a window, or a browser tab. `getActiveWindowInfo()` reads only the track label and `displaySurface` — it cannot enumerate OS windows.
  - `frameFrom()` produces **two** products: a 240 px-wide RGBA buffer (`ANALYSIS_WIDTH = 240`) and a JPEG of at most 768 px width at quality 0.6 (`ENCODE_MAX_WIDTH`).
  - `captureIfShared()` returns the frame **only if this same stream is already live**; it never opens a picker, and returns `null` otherwise.
- Consequence: computer-use capture **depends on an unrelated browser share** that was opened earlier by path 1 or 3. `bridge.ts` L626–640 says this explicitly ("uses a screen that is ALREADY shared and otherwise works on UI Automation text alone").
- If the user chooses "entire screen" while Krisha's window is in front, the capture **is Krisha's own window**. Nothing in the code selects or prefers the target application.

### A.3 Where OCR actually runs

`src/agent/spf/visualInspection.ts` owns the only OCR engine: Windows.Media.Ocr through a persistent `powershell.exe` worker (`OcrWorker`, spawned at `boot()`). Two entry points are used in production:

1. `inspectImageForTransmission()` — SPF gate, called by `POST /api/vision/analyze` (server.ts, before `generateContentWithFallback`) and by `POST /api/computer/vision` (server.ts L4380–4400). Fail-closed: any engine error, bad bounding box, timeout, unchanged payload or failed second pass returns `decision:'block'`.
2. `screenUnderstandImage()` — local understanding, called by `POST /api/screen/understand` (server.ts L3658–3678). Per-line SPF screening replaces sensitive lines with placeholders; output stays on the device; rate-capped at 20/min; **not** stop-blocked.

OCR is **not** invoked by `screen.observe`, by the goal runner, or by `GeminiVisionProvider` (the model does the reading there). The goal runner therefore has no OCR at all.

### A.4 Privacy screening before transmission

- Client-side metadata gate: `GeminiVisionProvider.analyze()` calls `spfFirewall.inspectImageTransfer(...)` **before** `fetch`.
- Server-side pixel gate: `inspectImageForTransmission()` runs before every Gemini image call on both routes; a `redact` decision replaces the payload with the sanitized JPEG; a `block` returns `{success:false, spfBlocked:true}`.
- Response screening: `spfScreenItem` on every returned string (client `geminiVision.ts`), plus server-side `strip` on the analysis object.
- `/api/screen/understand` never transmits; it screens each OCR line before returning it.
- **Gap:** the analysis image is 240 px RGBA and the transmitted image is ≤768 px JPEG. OCR at that scale loses small text, and the SPF gate inspects exactly the same downscaled pixels it then sends — so unreadable pixels are also un-inspectable pixels.

### A.5 UI Automation

`src/agent/computerUseGoal/uia-snapshot.ps1` reads the **foreground** window only, through `AutomationElement.FromHandle(GetForegroundWindow())`, and emits:

```powershell
$elements.Add([ordered]@{ id = [string]$c.AutomationId; name = [string]$c.Name })
```

It reads **name and automation id only**. It never reads `ValuePattern.Value`, `TextPattern.DocumentRange.GetText()`, `ControlType`, `IsEnabled`, or bounds. `krishaDriver.ts` therefore reports `capabilities.clickText: false` and relies on accessible names. Notepad's typed body text is a document value, not an element name, so it is **invisible** to the runner.

### A.6 Timeout budgets (current values)

| Layer | Budget | File |
|---|---|---|
| `ScreenObserver` capture | 8 000 ms | `screenObserver.ts` `CAPTURE_TIMEOUT_MS` |
| `screen.observe` tool | 25 000 ms | `screenTools.ts` |
| Goal-runner capture | 5 000 ms (settles to "no image") | `krishaDriver.ts` `CAPTURE_TIMEOUT_MS` |
| UIA snapshot request | 20 000 ms | `uiaSnapshot.ts` `REQUEST_TIMEOUT_MS` |
| One vision decision | 150 000 ms | `krishaVision.ts` `REQUEST_TIMEOUT_MS` |
| `computer.achieve` runner | 90 000 ms (recipe path), 900 000 ms (vision path) | `achieve.ts` `VISION_LIMITS`, `computerAchieveTool.ts` |
| `computer.achieve` **tool** timeout | 110 000 ms | `computerAchieveTool.ts` `timeoutMs: maxMs + 20_000` |

The tool timeout (110 s) is shorter than one allowed vision call (150 s) and far shorter than the vision runner budget (15 min). This is an inconsistency, not a preference.

### A.7 Failure behaviour

- Permission denied / capture unsupported / capture failed / analysis failed / provider unavailable / timeout are distinct `ObserverError` kinds, mapped to tool error kinds in `screenTools.ts` `ERROR_KIND_MAP`. Honest.
- `uiaSnapshot.ts` distinguishes an **abort** (HTTP 423 → `EmergencyStopActiveError`), a **refusal** (`ObservationUnavailableError`, not retried for 4xx), and a **ran-but-empty** snapshot (`null`). Honest.
- Goal runner: no image → `RawObservation.image` stays `undefined` → the vision call posts no image → `/api/computer/vision` answers `{success:false, reason:'no_image'}` (server.ts L4358–4361) → the step fails.
- OCR failure on path 1 is swallowed (`catch {}` in App L1390) and the local pixel summary is shown instead. The user is told a summary was produced, but not that OCR failed.

---

## B. REMAINING DEFECTS

Finding IDs: legacy IDs are kept where the repair report already assigned one. New post-repair defects use the `PR-` namespace so the old ID space stays stable. Severity is impact on trustworthy screen work.

### PR-C1 — Computer-use capture depends on an unrelated browser share (was R-05) — **P0**

- **File/function:** `src/agent/bridge.ts` L620–640 (`capture: async () => captureSource.captureIfShared()`); `src/agent/vision/browserCapture.ts` `captureIfShared()`; `src/agent/computerUseGoal/krishaDriver.ts` `currentFrame()`.
- **Reproducible behaviour:** start the app, grant mouse/keyboard/screen permissions, run "Open Notepad and type X" without first using "read my screen". `captureIfShared()` returns `null` every time, so `observe().image` is always `undefined`. The vision step gets `no_image`.
- **Root cause:** the only permissioned capture is a `getDisplayMedia` stream owned by the chat/manual path. The goal runner reuses it if it happens to exist; it never requests one, because the picker is modal and would steal focus (documented in the code comment).
- **Classification:** CONFIRMED (code); runtime consequence LIKELY.
- **Depends on:** PR-C8 (a typed capture request is needed before the runner can own a stream).

### PR-C2 — The agent screen tool never performs OCR (was D-03) — **P0**

- **File/function:** `src/agent/bridge.ts` L322–327 (`new ScreenObserver({captureSource, events, permissions})` — no `offlineVision`, so the constructor default `true` applies); `src/agent/vision/screenObserver.ts` `getCurrentState()` (downgrade branch); `src/agent/vision/screenTools.ts` `execute` (returns `fail('The local capture cannot read the visible content…')`).
- **Reproducible behaviour:** send "what do you see on my display?" (a phrasing that is not the App's `isScreenReadCommand` regex). The request reaches the agent, `screen.observe` runs, the provider is `local_pixel_heuristics`, `texts` is empty, and the tool fails honestly — with no OCR attempt.
- **Root cause:** the offline-vision guarantee is enforced by silently downgrading `'cloud'` to the pixel provider; the OCR route (`/api/screen/understand`) is only wired into `handleReadScreen` and `ScreenUnderstandingService`, never into `screen.observe`.
- **Classification:** CONFIRMED (code); the earlier planner probe ("look at my screen" → `[screen.observe]`) shows the route exists.
- **Depends on:** nothing. Fix is local to `screenTools.ts` + `screenObserver.ts`.

### PR-C3 — Two divergent screen-read paths produce different answers — **P1**

- **File/function:** `src/App.tsx` `isScreenReadCommand` (L2384–2391) + `handleReadScreen`; vs `src/agent/planner.ts` `classifyScreenIntent` + `screenTools.ts`.
- **Reproducible behaviour:** "read my screen" gives OCR text; "look at my display" or "check my monitor" gives either a pixel summary or an honest failure, depending on wording.
- **Root cause:** routing is decided by two independent regex sets with different coverage, and only one path implements OCR.
- **Classification:** CONFIRMED.
- **Depends on:** PR-C2.

### PR-C4 — Capture resolution cannot preserve readable text — **P1**

- **File/function:** `browserCapture.ts` `ANALYSIS_WIDTH = 240`, `ENCODE_MAX_WIDTH = 768`, `ENCODE_QUALITY = 0.6`.
- **Reproducible behaviour:** a 1080p screen becomes a 240×135 analysis buffer; small UI text (9–11 pt) is unreadable in the buffer and marginal in the 768 px JPEG.
- **Root cause:** the analysis buffer was sized for change detection, not reading; the same buffer is reused for local vision output.
- **Classification:** CONFIRMED (dimensions); OCR quality impact UNVERIFIED on the machine.
- **Depends on:** PR-C2 (fixing OCR without fixing scale only moves the failure).

### PR-C5 — UI Automation returns names, not control values (was R-04 enabler) — **P0**

- **File/function:** `src/agent/computerUseGoal/uia-snapshot.ps1` element loop; `uiaSnapshot.ts` `UiaElement` / `normalizeElement`; `krishaDriver.ts` `readElementText()`.
- **Reproducible behaviour:** open Notepad, type text, call `/api/computer/uia-snapshot`. The reply contains the window title and menu items; the document body text is absent. `readElementText({automationId:'15'})` (the Notepad edit control) returns `null` because `id`/`name` carry no value.
- **Root cause:** the script only serialises `Current.Name` and `Current.AutomationId`. No `ValuePattern`/`TextPattern` is queried.
- **Classification:** CONFIRMED.
- **Depends on:** nothing. This is the single highest-value fix in stage 2.

### PR-C6 — Timeout budgets are mutually inconsistent — **P1**

- **Files:** table in A.6.
- **Reproducible behaviour:** a slow but valid vision decision (say 120 s) is aborted by the 110 s tool timeout, so the run reports a generic screen-control failure instead of a budget message.
- **Root cause:** each layer was tuned separately; `computer.achieve`'s outer timeout predates `VISION_LIMITS`.
- **Classification:** CONFIRMED (values); user-visible effect LIKELY.
- **Depends on:** nothing.

### PR-C7 — No target-window identification; self-capture confusion is possible — **P1**

- **File/function:** `browserCapture.ts` `getActiveWindowInfo()` (track label only); `krishaDriver.ts` `observe()` prefers the UIA title when available.
- **Reproducible behaviour:** with "entire screen" shared and Krisha in front, the image is Krisha's window while the UIA title is also Krisha's. A typed goal would be attempted against the wrong surface.
- **Mitigation already present:** `goalRunner.windowGuard` refuses `type`/`key` when the active title does not match `allowedWindows`/`intoWindow` — but only when the title is readable, and the vision path passes no `allowedWindows`.
- **Classification:** PARTIALLY CONFIRMED.
- **Depends on:** PR-C5 (title + process identity make a reliable target check possible).

### PR-C8 — Capture permission cannot be requested by a task — **P2**

- **File/function:** `bridge.ts` capture closure; `screenTools.ts` `retryPolicy: {maxAttempts: 1}`.
- **Reproducible behaviour:** a task that needs the screen cannot ask for it without the user typing a screen-read chat message first.
- **Root cause:** the picker is deliberately never opened inside a task. Correct for focus safety, but no explicit operator grant exists as an alternative.
- **Classification:** CONFIRMED (by design), needs a design decision (G.1).
- **Depends on:** G.1.

### PR-V1 — No verifier for typed text in an application (Notepad) (was R-04) — **P0**

- **File/function:** `src/agent/computerUseGoal/achieve.ts` `matchRecipe()` / `DEFAULT_RECIPES` (calculator, open-app, chrome, youtube, whatsapp only); `computerAchieveTool.ts` `verifyGoal` requires `output.verification.method === 'verifier'`.
- **Reproducible behaviour:** "Open Notepad and type Krisha test successful" runs the goal runner; the model types; no verifier exists for the document body; `verified` stays false; the tool returns `verification_failed` with "I could not confirm…". Honest, but the capability is unusable.
- **Root cause:** the only deterministic verifiers read an element **name** (Calculator `CalculatorResults`), a window **title**, a page title, or a WhatsApp sent-file row. Typed content has no reader.
- **Classification:** CONFIRMED.
- **Depends on:** PR-C5.

### PR-V2 — `criteria` and `evidence-quote` successes are downgraded to failure — **P1**

- **File/function:** `goalRunner.ts` `finish()` (verified when method is `verifier` | `criteria` | `evidence-quote`); `computerAchieveTool.ts` `verifyGoal` and `execute` (accept `verifier` only).
- **Reproducible behaviour:** a vision-path run that ends with model-declared criteria or a quoted evidence line reports `verified:true` from the runner, then the tool converts it to an unverified failure.
- **Root cause:** intentional hardening (model claims are not independent evidence) applied at the tool boundary, but the runner still produces those methods, so the two layers disagree.
- **Classification:** CONFIRMED.
- **Depends on:** decision G.3. Do not "fix" by trusting the model.

### PR-V3 — "In <app>, type …" never reaches the goal runner (was D-02/R-03) — **P0**

- **File/function:** `src/agent/computerUseGoal/screenGoalDetection.ts` `IN_APP_RE` (requires "<verb> … in <app>") and `COMPOUND_RE` (requires "open … and …"); `planner.ts` `classifyStep` fallback to `system.note`.
- **Reproducible behaviour:** "In Notepad, type Krisha test. Do not perform any other action." matches neither shape. The earlier planner probe produced a single `system.note`. `system.note` cannot be verified and is excluded from workflow learning.
- **Root cause:** the fronted-locative form is not in the grammar, and the negation clause ("Do not perform any other action") further changes the clause shape.
- **Classification:** LIKELY (static grammar + prior probe); re-confirm with a planner-only probe in stage 2.
- **Depends on:** nothing.

### PR-L1 — A stored correction can never become verified, so it blocks promotion forever (was L-02) — **P0**

- **File/function:** `learningService.ts` `recordCorrection()` sets `verified: false`; `errorAnalysis.ts` `validateCorrection()` exists (**zero call sites** — verified by project-wide search); `skillPromotionGate.ts` L95 rejects any workflow with an unverified correction.
- **Reproducible behaviour:** record one user correction against a workflow by chat; run the workflow to repeated verified success; promotion still fails with "workflow has unverified corrections".
- **Root cause:** the verification lifecycle was designed but never wired. No code path can promote a correction after evidence arrives.
- **Classification:** CONFIRMED.
- **Depends on:** nothing; needs a defined evidence rule (G.4).

### PR-L2 — The repeated-failure blocker produces no correction and no replan (was L-03) — **P1**

- **File/function:** `agentCore.ts` L322–337: three identical recent failures throw before `planner.makePlan`. `planner.proposeAlternative()` exists for step-level failures only.
- **Reproducible behaviour:** fourth identical attempt is refused with "The same tool failure occurred on three recent attempts." Nothing is learned; the user must rephrase.
- **Root cause:** the blocker is a stop, not a recovery path. The failure signature is computed but discarded.
- **Classification:** CONFIRMED.
- **Depends on:** PR-L1 (a candidate correction needs somewhere to go).

### PR-L3 — Learned context reaches tools, not the planner (was L-07/L-09) — **P1**

- **File/function:** `agentCore.ts` L306–311 stores `learned.formatted` on the task; L1106 passes `learnedContext` into the tool context; `planner.makePlan(task.goal)` receives only the goal. No baseline-vs-learned measurement exists.
- **Reproducible behaviour:** a verified correction is retrieved into the task record and tool prompts, but the plan's steps are identical with and without it.
- **Root cause:** the planner interface has no context parameter.
- **Classification:** CONFIRMED.
- **Depends on:** decision G.2 (bounded text into the planner, not new tools).

### PR-L4 — Learning retrieval relevance is untested (was L-08) — **P2**

- `learningOrchestrator.buildReasoningContext()` scores concepts ≥0.16 similarity and corrections by similarity; no benchmark asserts precision/recall, and no test proves an irrelevant correction is not injected.
- **Classification:** CONFIRMED (absence of evidence).

### PR-S1 — Security acceptance: tested vs source-only vs supervised — **P1**

See the matrix in section E. Summary of the evidence gap:

- **Tests exist:** route enforcement (`test-e5-m1.ts`), SafetyGate + emergency stop (`test-safety-phase18.ts`, `test-estop-deactivate.ts`), SPF text and visual (`test-spf.ts`, `test-spf-visual.ts`, `test-spf-security-acceptance.ts`), vault (`test-lpv-security.ts`, `test-lpv-security-acceptance.ts`), trust fixes (`test-trust-fixes.ts`), exec gate (`test-exec-gate.ts`), process monitor (`test-process-monitor.ts`), persistence/shutdown (`test-security-persistence-acceptance.ts`), isolation (`test-isolation.ts`), permission mirror (`test-permission-mirror.ts`).
- **Source-only, no dedicated test read:** `localOnlyGuard` (`src/server/localOnlyGuard.ts`, mounted at `server.ts` L560–562 only when bound to loopback). No `scripts/test-localonly*.ts` exists.
- **Not applicable / not implemented:** there is **no WebSocket server** in `server.ts` (the only `WebSocket` in the repo is the CDP client in `browserCdp.ts`). "WebSocket transport protections" therefore cannot be tested — record it as N/A, do not build one.
- **Requires supervised Windows verification:** emergency-stop abort during a real mouse/keyboard run, server-side 423 behaviour, kill-and-restart of the OCR/PowerShell workers, tray shutdown races.

### PR-R1 — Model catalog still fragmented (was R-10) — **P2**

Out of scope for this stage by the user's instruction. Recorded only so the ID is not lost: `server.ts` model list, `src/agent/routing/modelProfiles.ts`, grounding hardcode, and `chatAvailability.ts` do not share one catalog.

### B.1 Finding-ID reconciliation (including R-14)

| ID | Source status | Battlefield status now |
|---|---|---|
| D-01…D-06 | Original audit | Partially fixed as the repair report states; D-03 remains open under PR-C2/PR-C4 |
| M-01…M-09 | Original audit | M-09 (browser/server memory ownership) still open; unchanged by this pass |
| R-01…R-13 | Original audit | R-05 = PR-C1 (open); R-06 (duplicate computer implementation) still open; R-10 = PR-R1 |
| **R-14** | **No such finding exists** | **RETIRE.** A project-wide search finds `R-14` only inside `KRISHA_REPAIR_COMPLETION_REPORT.md` (L7, L34). The report itself says "R-14 has no corresponding bullet" and then classifies it `NOT_APPLICABLE`. Keep that verdict; delete the row from future reports do not invent a finding. |
| L-01…L-09 | Original audit | L-01 fixed; L-02 = PR-L1; L-03 = PR-L2; L-04 now wired (`bridge.ts` L827–839 calls `checkRegression`); L-08 = PR-L4; L-09 = PR-L3 |

No missing or shifted IDs were found beyond R-14. Do not renumber the series.

---

## C. CODEX IMPLEMENTATION SEQUENCE

Rules for every stage: change only the named files, add the named tests, run `npx --no-install tsx scripts/<suite>.ts`, and keep `npm run test:repairs` green. Do not add a new capture framework, a new OCR engine, or a new model client.

### Stage 1 — Capture and OCR on one path

**Goal:** `screen.observe` returns readable text through the local OCR route; capture failures are typed; nothing is uploaded unless explicitly requested.

**Files to change**

1. `src/agent/vision/screenObserver.ts`
   - Add an injectable `ocr?: (frame: CapturedFrame, ctx) => Promise<{lines: Array<{text:string; bounds?:Bounds; confidence:number}>; provider:string; summary?:string; redactedLines?:number}>` option, defaulting to `undefined`.
   - In `getCurrentState()`, when the effective provider is `local` and `this.ocr` is present: call OCR on the encoded frame, merge the returned lines into `analysis.texts` (do not fabricate `elements`), and set `analysis.provider = 'local_ocr'`. Keep the pixel analysis for `elements`/signature.
   - Do **not** change the offline downgrade rule. OCR is local, so it is allowed under offline vision.
2. `src/agent/vision/screenTools.ts`
   - In `screen.observe.execute`, keep the current fail-closed check, but add `ocrAttempted: boolean` and `ocrFailure?: ObserverErrorKind` to the failure output so the model and the report can say *why* the reading failed.
3. `src/agent/bridge.ts`
   - Pass `ocr` into the `ScreenObserver` used by the tools: a small function that POSTs the frame `dataUrl` to `/api/screen/understand` and maps `result.lines` to `{text, bounds, confidence}` using `width`/`height`. Reuse the exact mapping already written in `screenUnderstanding.refreshInternal`.
   - Do not duplicate the request logic: extract that mapping into `src/agent/vision/ocrFrame.ts` and import it from both places.
4. `src/agent/vision/browserCapture.ts`
   - Raise the analysis width for **reading** without changing change detection: add `READ_ANALYSIS_WIDTH = 960` and a `captureForReading()` that returns a 960 px RGBA buffer **plus** the ≤1600 px JPEG. Keep `captureAnalysis()` at 240 px for the watcher.
   - Gate the larger buffer behind the same permission check.
5. `src/App.tsx` `handleReadScreen`
   - Remove the silent `catch {}` on the OCR call; when OCR fails, append one sentence to the message: "Local OCR was unavailable (<reason>); this is a picture summary, not a reading of the text."

**Tests**

- Extend `scripts/test-screen-routing.ts`: injected OCR provider returns two lines → `screen.observe` succeeds with `texts.length === 2`; OCR throws → tool fails with `ocrFailure` set and `success === false`.
- New `scripts/test-screen-ocr-path.ts`: assert `screen.observe` never calls `/api/vision/analyze` under `offlineVision: true` (spy on `fetch`), and that the OCR transport is called exactly once per observe.
- Keep `test-vision-live.ts` and `test-spf.ts` green (they assert the existing provider names and SPF decisions).

**Acceptance**

- `screen.observe` on a synthetic frame with text yields the text, provider `local_ocr`, and zero network calls to any cloud destination.
- With OCR unavailable, the tool fails with a typed reason and no invented text.
- `npm run test:repairs` still exits 0.

**Risks / dependencies**

- Downscaling: do not exceed 1600 px for the encoded frame; SPF OCR and the read path share one worker (`configureSharedOcrWorker`), so a large frame slows both.
- Do not pass `analyze:'cloud'` from the tool by default; that would break the offline guarantee and the existing `test-spf` assertions.

### Stage 2 — Live computer-use verification (the Notepad acceptance case)

**Goal:** a typing task is verified by reading the control value, or it fails honestly; the runner never depends on a browser share to *see*.

**Files to change**

1. `src/agent/computerUseGoal/uia-snapshot.ps1`
   - For each element, additionally read:
     - `$c.ControlType.ProgrammaticName` → `type`
     - `$c.BoundingRectangle` → `bounds` (skip if empty)
     - value text: if the element supports `ValuePattern`, read `ValuePattern.Current.Value`; else if it supports `TextPattern`, read `TextPattern.DocumentRange.GetText(-1)`; truncate to 2 000 chars; strip control bytes.
   - Keep `id` and `name` unchanged (backward compatible). Add `value` and `type` fields only.
   - Keep the script read-only, single-pass, `MaxElements` bounded, and UTF-8 safe (`ConvertTo-SafeJson`).
2. `src/agent/computerUseGoal/uiaSnapshot.ts`
   - Extend `UiaElement` with `value?: string; type?: string; bounds?: {x,y,width,height}`; normalise them; add `readUiaValue(automationId)`.
3. `src/agent/computerUseGoal/computerUseTypes.ts` + `krishaDriver.ts`
   - Populate `RawObservation.elements` from the snapshot (bounds are now available), set `capabilities.clickText: true` **only if** bounds are present for at least one element, and make `readElementText` return `value` first, then `name`.
4. New `src/agent/computerUseGoal/textEntryRecipe.ts`
   - Match `in <app>, type "<text>"` and `open <app> and type "<text>"` (and the bare `type "<text>" in <app>` form).
   - Decider: launch/focus the app, verify the foreground title, click the document area **only** if its UIA element is known, type the text, then wait for the value to contain the text.
   - Verifier `app-text-content`: `readElementText({automationId: <edit control id>})` (or the element whose `type` is `Document`/`Edit`) must contain the expected text; on mismatch report expected vs actual (truncated to 80 chars).
   - Refuse when no edit/document element exists: `{ok:false, detail:'no readable text control in "<title>"'}`.
5. `src/agent/computerUseGoal/achieve.ts`
   - Add the recipe to `DEFAULT_RECIPES` **after** the specific ones.
6. `src/agent/computerUseGoal/screenGoalDetection.ts`
   - Add the fronted-locative shape `^in\s+(the\s+)?<app>\s*,\s*(type|enter|write)\b` and the negated-tail guard, so PR-V3 disappears and the clause reaches `computer.achieve`.
7. `src/agent/computerUseGoal/computerAchieveTool.ts`
   - Fix the timeout: `timeoutMs: (deps.limits?.maxMs ?? 90_000) + 30_000`, and when the route is `vision`, use the vision budget (export it from `achieve.ts`) — or, simpler and safer, cap `VISION_LIMITS.maxMs` at the tool timeout minus one vision call. Pick one and assert it in a test.
   - Keep the `method === 'verifier'` success rule. Do not accept `criteria`/`evidence-quote` as success (PR-V2 stays strict until G.3 is answered).

**Tests**

- New `scripts/test-text-entry-verifier.ts`: simulated driver whose `readElementText` returns the typed text → `verified:true`, route `recipe`, `method:'verifier'`; returns a different text → `verified:false` with expected/actual; returns `null` → `verified:false` with "no readable text control".
- Extend `scripts/test-computer-use.ts`: the "open notepad" case still passes; add "In Notepad, type hello" reaching the recipe, not `system.note`.
- Extend `scripts/test-uia-snapshot-encoding.ts`: assert the script reads `ValuePattern`/`TextPattern`, still never calls `exit`, and still emits `ConvertTo-SafeJson`.
- New `scripts/test-timeout-consistency.ts`: `computer.achieve` tool timeout ≥ one vision call + settle overhead.

**Acceptance**

- Synthetic: typing verified only from a control value; a wrong value fails; a missing control fails with a typed reason.
- Live (supervised, section D): the user types a supplied sentence, the answer reports the exact text read back from Notepad, and the episode is `verified`.

**Risks / dependencies**

- Notepad's edit control on Windows 11 may expose `TextPattern` instead of `ValuePattern`; the script must try both and the verifier must accept either.
- Reading a document value can capture private content. Truncate, never log, and screen it through `spfScreenItem` before it enters a message or episode.
- Depends on Stage 1 for nothing, but the same frame scale and permission rules apply.

### Stage 3 — Learning effectiveness

**Goal:** a verified correction changes a later plan, and the change is measured.

**Files to change**

1. `src/agent/learning/errorAnalysis.ts`
   - Keep `validateCorrection`; make it require evidence (episode id + observed result) and record `validatedAt`.
2. `src/agent/learning/learningService.ts`
   - Add `verifyCorrection(correctionId, evidence)` that sets `verified:true` **only** when the attached evidence is a verified episode (`outcome==='pass' && verified`) whose goal matches the correction's workflow, and emits `CORRECTION_VERIFIED`.
   - Expose `promoteCorrection` through `learningOrchestrator` so the bridge can call it from the terminal-event listener (`bridge.ts` L827–839) — the same place `checkRegression` now runs.
3. `src/agent/agentCore.ts`
   - Replace the bare throw at L333 with a bounded recovery: build a `correctionCandidate` from `failureSignature`, ask `planner.proposeAlternative` **only** for the failing step, and if no alternative exists keep the current stop with the same message plus the candidate's id. Never loop more than once per ten-minute window.
4. `src/agent/planner.ts`
   - Add an optional second parameter `context?: {learned?: string; corrections?: string[]}` to `makePlan`. Use it only to pick between already-classified clauses (e.g. swap a repeated failing tool for a candidate alternative). Do not let it add new tools or bypass gates.
5. `src/agent/agentCore.ts` L306–311 / L338
   - Pass `learned.formatted` (truncated, sanitised) into `makePlan`.
6. New `scripts/bench-learning-effect.ts` (synthetic, deterministic)
   - Fixture A: goal G fails with tool T twice; a verified correction says use T′. Assert the next plan for G contains T′.
   - Fixture B: same without the correction; assert the plan is unchanged.
   - Emit a JSON line `{baselineSteps, learnedSteps, changed: true|false, correctionUsed: id}` and exit non-zero when `changed !== true`.
   - This is the objective benchmark the repair report says is missing.

**Tests**

- `scripts/test-learning-verification.ts`: correction stays unverified without evidence; becomes verified with a matching verified episode; promotion then succeeds.
- `scripts/test-learning-regression.ts`: keep; add the case "unverified correction blocks promotion" (still true) and "verified correction allows promotion".
- `scripts/test-planner-coverage.ts`: the repeated-failure case now reports a candidate id, and still stops.

**Acceptance**

- Synthetic: `bench-learning-effect` exits 0 with `changed:true`; the unreferenced run reports `changed:false`.
- Integration: one correction → one verified episode → promotion allowed; no safety stop, no retry loop.
- Live: not required for this stage; the benchmark is the evidence.

**Risks / dependencies**

- A correction must never become `verified` from a model claim. Evidence = verified episode only.
- `proposeAlternative` must not re-enter the blocked tool.
- Depends on Stage 2 for a real verified computer-use episode; the benchmark can use synthetic tools.

### Stage 4 — Security and final acceptance

**Goal:** close the evidence gaps, run the supervised checks, and record what was actually observed.

**Files to change**

1. New `scripts/test-localonly-guard.ts` — assert: allowed Host/Origin pass; `evil.example` Host is rejected; cross-site `Sec-Fetch-Site` is rejected; rejection happens before body parsing; `onReject` is called.
2. `scripts/real-machine-check-safety.ts` (exists) — extend with: emergency stop during a goal run returns 423 and the run reports `aborted`; deactivation restores; no operator credential → recovery refused.
3. `src/agent/computerUseGoal/krishaVision.ts` / `uiaSnapshot.ts` — on 423 set `AbortedError` (already done) and assert it in `test-computer-critical-repairs.ts`.
4. `server.ts` — no functional change expected. Verify (test, do not edit) that `/api/screen/understand` stays read-only and un-blocked, and that every image route is stop-blocked.
5. `KRISHA_REPAIR_COMPLETION_REPORT.md` — add a short "post-repair" appendix with the R-14 retirement and the new PR- IDs. Do not rewrite history.

**Acceptance**

- All listed suites exit 0 with one command each.
- One supervised Windows session (section D) is recorded with: build hash, date, what was observed, and what failed.

---

## D. SUPERVISED WINDOWS TEST PROCEDURE

Synthetic content only. No personal documents, no credentials, no private chat windows. Stop at the first unexpected action (mouse moves to an unintended place, text appears in the wrong window).

1. **Prepare.** Open a new empty Notepad with an unsaved blank document. Close everything else except Krisha. Do not open email, banking, password managers or personal photos.
2. **Start.** Run the production build locally (`npm run build`, then the normal start command). Note the time.
3. **Grant.** In Krisha, grant screen observation, mouse control and keyboard control. Confirm the UI shows them as granted.
4. **Capture available?** Send: *"read my screen"*. Choose **the Notepad window** in the picker (not the whole desktop). Expected: a reading of the empty document, or an honest "no readable text" — never invented content. Record the exact answer.
5. **OCR works?** Type `SYNTHETIC KRISHA LINE 42` into Notepad by hand. Send: *"read my screen"*. Expected: the line appears in the answer. If it does not, stop: Stage 1 is not done.
6. **Typed task.** Send: *"In Notepad, type SYNTHETIC CHECK OK. Do not perform any other action."*
   - Expected: the runner focuses Notepad, types the sentence, reads the document value, and reports the **exact** text.
   - Failure signs to record: `system.note`, "could not confirm", text typed into another window, mouse clicking without a visible reason.
7. **Wrong-value check.** Delete one character by hand, then ask Krisha to verify the same goal (or re-run). Expected: an honest mismatch report, not a success.
8. **Unreadable surface.** Share a window whose text is not readable (for example a fully black image viewer with one known label). Ask: *"what do you see?"* Expected: an honest failure or placeholder, never fabricated text.
9. **Permission denied.** Start a fresh session, deny the screen picker. Send: *"read my screen"*. Expected: one clear permission message, no retry loop, no crash.
10. **Emergency stop.** Start a harmless screen task, press the stop control (or Ctrl+Alt+X). Expected: the run stops at once and says it stopped; no further keystrokes after the press.
11. **Restart.** Restart the app. Request the screen again. Expected: the picker is shown again (no silent reuse of a dead stream) and the OCR worker reboots (first read may be slower).
12. **Record.** Write the observations, with the exact messages Krisha produced, into a short note next to the report. Do not paste private text.

---

## E. SECURITY REGRESSION MATRIX

| Protection | Implementation | Automated evidence | Gap | Supervised check |
|---|---|---|---|---|
| Loopback bind | `server.ts` L556–562 | none dedicated | **No test** | Confirm server refuses non-loopback Host |
| Host/Origin/CSRF guard | `src/server/localOnlyGuard.ts` | none dedicated | **No test** | Same as above |
| Operator auth | `initOperatorAuth`, cookie + header middleware | covered indirectly by route tests | partly source-only | Fresh browser without token is refused |
| Route enforcement (permission → stop → rate → audit) | `ENFORCED_ROUTES`, `server.ts` L608+ | `test-e5-m1.ts` | image routes included? assert explicitly | Direct POST while stopped → 423 |
| SPF metadata gate | `spf` firewall | `test-spf.ts`, `test-trust-fixes.ts` | — | — |
| SPF pixel inspection + redaction | `visualInspection.ts` | `test-spf-visual.ts`, `test-spf-security-acceptance.ts` | needs real WinRT OCR confirmation | Redacted screenshot is unreadable |
| PermissionManager / SafetyGate | `permissions.ts`, `safety/` | `test-safety-phase18.ts`, `test-exec-gate.ts` | — | Denied permission blocks the tool |
| Explicit operator grants | `permissionConfirmation.ts` | `test-approval-surface.ts` | UI acceptance unverified | Confirmation card appears and is required |
| Emergency stop | `EmergencyStop`, `achieveSignal` | `test-estop-deactivate.ts`, `test-safety-phase18.ts` | no live run abort test | Procedure D.10 |
| Audit + secret redaction | `safety/auditLog.ts`, `redactEpisode` | `test-episode-log.ts`, `test-security-intel.ts` | — | Inspect one audit record |
| WebSocket transport | **does not exist** | N/A | **N/A — do not build** | — |
| Process monitor / identity | `processMonitor.ts` | `test-process-monitor.ts` | — | Kill a worker, confirm detection |
| Shutdown race | persistence/session store | `test-security-persistence-acceptance.ts` | needs real tray shutdown | Close during a task, reopen |
| Filesystem/recovery boundary | fs routes, rollback/quarantine | `test-e5-m1.ts`, containment tests | — | Refuse a path outside the approved root |

Do not run destructive recovery procedures. Use temporary directories and the existing sandbox env (`KRISHA_SANDBOX_DIR`) as the other suites do.

---

## F. DEFINITION OF DONE

**Synthetic (must be green, one command each)**

- `npx --no-install tsx scripts/test-screen-ocr-path.ts` → 0
- `npx --no-install tsx scripts/test-text-entry-verifier.ts` → 0
- `npx --no-install tsx scripts/test-timeout-consistency.ts` → 0
- `npx --no-install tsx scripts/bench-learning-effect.ts` → 0 **and** prints `changed:true`
- `npx --no-install tsx scripts/test-localonly-guard.ts` → 0
- `npm run test:repairs` → 0 (12 suites)
- `npm run lint` → 0, `npm run build` → 0

**Integration (must be green, no live desktop)**

- `screen.observe` returns OCR text from an injected OCR transport, provider `local_ocr`, and makes zero cloud calls.
- A typing goal with a simulated control value verifies; with a wrong value it fails; with no control it fails with a typed reason.
- One correction + one verified episode → promotion; without evidence → still blocked.
- Blog: `computer.achieve` tool timeout ≥ vision call timeout + settle margin.

**Actual Windows acceptance (must be recorded, not just claimed)**

- Procedure D steps 4–11 each have an observed result written down.
- The Notepad answer contains the exact synthetic sentence.
- A wrong value produces an honest mismatch.
- Denied permission produces one clear message and no retry.
- Emergency stop stops the run before another keystroke.
- No private text appears in any message, log or episode.

A capability is **done** only when the Windows row above is recorded. A green synthetic suite is necessary, never sufficient.

---

## G. UNRESOLVED DECISIONS (only what needs the user)

1. **How a task obtains a screen.** (a) Keep the current rule — the task uses a share the user opened by hand; (b) add an explicit "share for this task" grant from the UI that opens the picker once and pins the stream for the task; (c) add a native capture worker (screenshot of the whole desktop through PowerShell) with its own permission. All three are compatible with the existing code; (b) is the smallest safe change. This decides whether PR-C1 is fixed in Stage 2.
2. **May learned text enter the planner prompt?** Yes = PR-L3 can be fixed as written (bounded, sanitised, top 3 items). No = learning stays tool-level and L-09 can only be benchmarked, never improved.
3. **Is model-declared `criteria` ever acceptable as success for screen tasks?** The current answer is no (PR-V2). Changing it weakens the one guarantee the repair added. Recommend keeping "no" and adding deterministic verifiers instead.
4. **What counts as evidence to verify a correction?** Recommendation: one verified episode of the same goal whose route used the corrected step, or an explicit operator confirmation recorded through the confirmation card. This is the only open design point in Stage 3.
5. **Is a 900 s vision budget intended for one screen task?** If not, cap it (for example 300 s) so the tool timeout and the UI stay consistent.

---

## Appendix — evidence index

| Claim | Where read |
|---|---|
| One capture instance, reused everywhere | `src/agent/bridge.ts` L321–340, L620–640 |
| `getDisplayMedia`, 240 px / ≤768 px | `src/agent/vision/browserCapture.ts` |
| Offline downgrade, provider selection, snapshot cache | `src/agent/vision/screenObserver.ts` `getCurrentState()` |
| Tool failure on unreadable local frame | `src/agent/vision/screenTools.ts` `execute` |
| Local pixels cannot OCR | `src/agent/vision/localPixelVision.ts` |
| OCR engine + fail-closed pipeline | `src/agent/spf/visualInspection.ts` |
| OCR route, rate cap, not stop-blocked | `server.ts` L3658–3678 |
| Vision routes + SPF gate + shared budget | `server.ts` L4300–4430 |
| UIA names only | `src/agent/computerUseGoal/uia-snapshot.ps1` |
| UIA client + typed errors | `src/agent/computerUseGoal/uiaSnapshot.ts` |
| Capture timeout 5 s, `captureIfShared` wiring | `krishaDriver.ts`, `bridge.ts` |
| Vision call 150 s | `krishaVision.ts` |
| Tool timeout 110 s, success rule `verifier` only | `computerAchieveTool.ts` |
| Verified methods incl. criteria/evidence | `goalRunner.ts` `finish()` L238 |
| Recipes and verifiers | `calculatorRecipe.ts`, `openAppRecipe.ts`, `chromeRecipe.ts`, `youtubeRecipe.ts`, `whatsappWebRecipe.ts` |
| In-app grammar gap | `screenGoalDetection.ts` `IN_APP_RE`, `COMPOUND_RE` |
| Repeated-failure blocker | `src/agent/agentCore.ts` L322–337 |
| Learned context to tools, not planner | `agentCore.ts` L306–311, L1106; `planner.makePlan` |
| Correction never verified; `validateCorrection` unused | `learningService.recordCorrection`, `errorAnalysis.ts` L109 |
| Promotion gate blocks unverified corrections | `skillPromotionGate.ts` L95 |
| Regression check now wired | `bridge.ts` L827–839 |
| Repair report claims and limits | `KRISHA_REPAIR_COMPLETION_REPORT.md` |
| No WebSocket server | project-wide search for `WebSocketServer` / `ws.Server` |
| Loopback guard, bind | `server.ts` L540–562, `src/server/localOnlyGuard.ts` |
