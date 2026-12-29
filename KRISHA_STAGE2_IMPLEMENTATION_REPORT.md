# KRISHA — STAGE 2 IMPLEMENTATION REPORT
## Computer Interaction & Deterministic Verification

| | |
|---|---|
| **Date** | 2026-12-27 |
| **Repository** | `C:\Users\Expert\OneDrive\Documents\GitHub\Krisha-AI` |
| **Branch / HEAD** | `main` / `3e92b4e583e566ba14f059b898e794b329a5b9f7` (`origin/main...HEAD` = 0 ahead, 0 behind) |
| **Delivered as** | **Uncommitted working-tree changes only** — 15 modified files, 9 new files, plus this report. Nothing staged, nothing committed, no branch, stash or reset operation. |
| **Environment used for the checks** | Windows 10.0.26300, Windows PowerShell 5.1, Node v24.19.0, the repo's own `node_modules` |

### How to read the labels

| Label | Meaning |
|---|---|
| **IMPLEMENTED** | The code is in the working tree. Says nothing about whether it was tested. |
| **AUTOMATED TEST PASSED** | A test that exercises the real code passed in the final run. **Synthetic unless stated otherwise**: no real keystrokes, no real Notepad. |
| **RUNTIME UNVERIFIED** | Depends on the real desktop, the running server or real applications and was **not** exercised live. Live Windows acceptance is still required. |
| **PARTIALLY IMPLEMENTED** | Only part of the requirement is met; the gap is stated. |
| **UNIMPLEMENTED** | Not done, and why. |

> Implementation and passing synthetic tests are **not acceptance**. Nothing in this report is a claim of live Windows acceptance. Stage 1 Windows OCR acceptance is still pending and is not claimed here either.

---

## 1. Executive summary

Krisha can now keep five states of a screen task apart — **requested, attempted, executed, independently verified, failed-or-unverified** — and report them without blending them.

1. **A typing request is an application task, not a note.** "Open Notepad and type …", "Type this into Notepad.", "Write this text in Notepad.", "Replace the existing text with this.", "Check whether the text was entered correctly." are routed to the screen-control tool (`computer.achieve`). Before Stage 2, three of these five never reached the agent: the app's gate sent them to inline chat, where the planner produced a `system.note` step marked "Noted (not executable yet)". The other two reached the tool, which had no routine for them and asked the model loop.
2. **A deterministic routine** (`text-entry`) now opens the app, focuses the editable text control, types the text **exactly once**, and then reads the document back through Windows UI Automation. It makes **zero model calls** and never hands the job to the model loop.
3. **Success has one meaning.** A run is a success only if a verifier's **own fresh read** of the document satisfies an explicit matching rule. Keystrokes that were sent are not text that landed. A mismatch, an empty document, an unsupported or failed read, a missing control — each is reported as what it is, and none of them is a success. Where independent verification is unavailable the result is **unverified**, never success.
4. **The trust boundary holds at four layers** (runner → tool → Agent Core → episode log). A model "done", a model-chosen criterion or a model-written evidence quote cannot produce a verified success for `computer.achieve`. A tool that merely returned `ok` leaves the task "uncertain", never "pass".
5. **UI Automation reports what a control is and why its text could or could not be read**: ControlType, AutomationId, name, rectangle, offscreen/enabled, ValuePattern/TextPattern availability, and a typed content result that keeps *empty*, *unavailable*, *withheld*, *skipped* and *failed* apart. Two real defects in the existing script were found by the new tests and fixed (§3.1).
6. **One timeout ladder, real cancellation, and no repeated screen-control run.** The 150-second and 15-minute budgets that sat inside a 110-second tool are gone; every deadline derives from one module. A timed-out or stopped run cannot continue or be re-run by retry, recovery or replanning. A killed PowerShell script is never replayed, and a worker race that could repeat a click and corrupt the next answer is fixed.

### Status at a glance

| Area | Status |
|---|---|
| UI Automation element information (§3.1) | IMPLEMENTED · AUTOMATED TEST PASSED · RUNTIME UNVERIFIED beyond the limited live checks in §8.4 |
| Notepad text-entry workflow (§3.2) | IMPLEMENTED · AUTOMATED TEST PASSED · **RUNTIME UNVERIFIED — the Stage 2 workflow never drove real Notepad.** One read-only UI Automation query of an open Notepad was made (§8.4) |
| Independent deterministic verification (§3.3) | IMPLEMENTED · AUTOMATED TEST PASSED · RUNTIME UNVERIFIED (same) |
| Intent routing (§3.4) | IMPLEMENTED · AUTOMATED TEST PASSED (pure planning functions; the live click-to-result path was not exercised) |
| Existing test suites (§8.3) | **No regression**: 55 pass before and after; the 42 that do not pass at HEAD behave identically; 19 were not run |
| Timeout and cancellation consistency (§3.5) | IMPLEMENTED · AUTOMATED TEST PASSED · RUNTIME UNVERIFIED for the server-side parts (HTTP 504/503, worker kill on emergency stop) |
| Never re-run a screen-control run (§3.6) | IMPLEMENTED · AUTOMATED TEST PASSED |
| Verification for `whatsapp.send_file` | **PARTIALLY IMPLEMENTED** — unchanged pre-existing rule still accepts a model-supplied evidence quote (§10) |
| Stage 3, Stage 4 | Not in scope; **nothing implemented** |
| Stage 1 Windows OCR acceptance | **Still pending — not claimed** |

### Bottom line

Everything above is implemented and covered by automated tests, which pass. Lint is clean, the build passes, and no existing suite regressed (§8.3). **None of it has been accepted live.** I did not send a single real keystroke or click, no text from a real document was printed, stored or shown to me, and I did not exercise the running server's routes or the emergency stop.

**Two things did happen on the real desktop, and you should know them before reading further.** First, **Calculator and Notepad were opened** — not by the Stage 2 workflow, but by an existing suite (`scripts/test-offline-app-instructions.ts`) that I ran for the before/after comparison and that launches both apps for real. Second, an existing suite (`scripts/test-uia-snapshot-encoding.ts`) runs the real snapshot script on **whatever window is in the foreground** when it runs; I ran it several times, and the result was parsed and discarded, never printed or saved. Details and what is still open: §8.4 and §10, item 3. Apart from one read-only query of that open Notepad (types and pattern availability only), your live Windows acceptance steps have not been started; §11 lists them and what to look for.

### Findings that deserve your attention (details in §10)

- On this machine, plain Win32 `EDIT` and WinForms controls of **another** process are reported by UI Automation as `ControlType.Pane` with no text pattern, so their text cannot be read. Against such an app the routine says so and types nothing — an honest failure, not a false success. **Real Notepad is not affected on this machine**: its editor is a `ControlType.Document` with TextPattern and ValuePattern (one read-only query, §8.4). Driving it was not done.
- `whatsapp.send_file` still reports success when the only backing is a model-supplied evidence quote. That is a previously accepted contract with its own acceptance suite, so I left it unchanged and flag it for your decision (§10, item 2).
- **Most existing suites do not pass at HEAD, and that is unchanged.** Of the 97 existing suites that can run without starting the server, 55 pass and 42 do not: 20 report 155 failed checks between them, 10 die with an uncaught error, 10 cannot load (they import a module that no longer exists), and 2 print an all-pass summary and never exit. Every one behaves exactly the same in the working tree (§8.3). I did not modify any of them.
- **Two existing suites touch the real desktop, and I ran them without knowing.** `scripts/test-offline-app-instructions.ts` starts the real Calculator and Notepad — windows it opened are still open on this desktop. `scripts/test-uia-snapshot-encoding.ts` reads whatever window is in the foreground. Nothing was typed, nothing of yours was printed or stored, and I did not close the windows because I cannot positively identify one of them as mine (§10, item 3).

---

## 2. Exact files changed

### 2.1 Modified — 15 tracked files, 805 insertions, 141 deletions, nothing staged

| File | + | − | What changed |
|---|---|---|---|
| `server.ts` | 54 | 25 | `PowerShellWorker`: late-exit race fix (`retire`), output tagged with its worker; `runMouseScript` never replays a script whose worker timed out or died; `/api/computer/uia-snapshot` returns `truncated`/`total` and answers 504 (timeout) or 503 (worker failure); `/api/safety/stop/activate` ends the input worker |
| `src/agent/computerUseGoal/uia-snapshot.ps1` | 77 | 34 | ControlType, rectangle, offscreen/enabled, pattern availability, typed content result; unreadable is never turned into empty; passwords withheld; read-only documents skipped; bounded reads; code lines ASCII |
| `src/agent/computerUseGoal/uiaSnapshot.ts` | 182 | 12 | Client normaliser for all of the above; 25 s backstop over the server's 20 s; timeouts and failed requests are thrown, never turned into an empty observation |
| `src/agent/computerUseGoal/krishaDriver.ts` | 146 | 25 | `textControlsOf`, `toContentRead`, `readTextControls()` (a fresh read), `setAbortSignal`; the run's signal passed to every input and read; change detection sees typed text; timed-out reads are not retried; `readContent` capability |
| `src/agent/computerUseGoal/computerUseTypes.ts` | 95 | 0 | Types: `TextControl`, `ElementContentRead`, `TextControlsRead`, `readTextControls`, `setAbortSignal`, `DecisionTimeoutError`, `requireActionBeforeDone`, `allowVisionFallback` |
| `src/agent/computerUseGoal/goalRunner.ts` | 55 | 2 | One decision may not outlive the time left in the budget (`decideWithin`, a real timer); `DecisionTimeoutError` ends the run as an honest time budget; `requireActionBeforeDone` |
| `src/agent/computerUseGoal/achieve.ts` | 31 | 9 | `textEntryRecipe` registered ahead of the open-app recipe; the 15-minute vision budget removed; a recipe with `allowVisionFallback: false` has the last word; the driver receives the run's abort signal |
| `src/agent/computerUseGoal/computerAchieveTool.ts` | 28 | 18 | Step timeout derived from `timeBudget.ts`; one budget for every path; honest wording for the unverified case ("I performed N action(s)…"); same budget for `whatsapp.send_file` |
| `src/agent/computerUseGoal/krishaVision.ts` | 32 | 11 | Vision backstop 150 s → 110 s; typed outcomes: `DecisionTimeoutError`, `AbortedError`, `BudgetExhaustedError` (HTTP 429) |
| `src/agent/computerUseGoal/openAppRecipe.ts` | 7 | 2 | `appLabel()` extracted, so the new routine names apps exactly as the open-app routine does |
| `src/agent/agentCore.ts` | 30 | 3 | Each step attempt gets its own `AbortController`, aborted when the step deadline fires and linked to the task's signal |
| `src/agent/planner.ts` | 18 | 0 | Text-entry requests classified as `computer.achieve` |
| `src/agent/planning/planEngine.ts` | 13 | 0 | Phase 16 replanning refuses a never-rerun capability |
| `src/agent/recovery/recoveryPolicy.ts` | 29 | 0 | `isNeverRerunCapability`; recovery returns `SAFE_STOP` for `computer.achieve` and `whatsapp.send_file` |
| `scripts/run-functional-repairs.ts` | 8 | 0 | Five Stage 2 suites registered in `npm run test:repairs` |

### 2.2 New — 9 files

| File | Lines | Role |
|---|---|---|
| `src/agent/computerUseGoal/textEntryRecipe.ts` | 769 | **Product**: request grammar, comparison rules, decider, verifier |
| `src/agent/computerUseGoal/timeBudget.ts` | 42 | **Product**: the one place every screen-task deadline derives from |
| `scripts/test-text-entry-verifier.ts` | 570 | Test (synthetic) |
| `scripts/test-uia-element-info.ts` | 542 | Test (synthetic) |
| `scripts/test-uia-snapshot-script.ts` | 504 | Test (real PowerShell script and real worker mechanism, fake elements) |
| `scripts/test-completion-integrity.ts` | 394 | Test (synthetic) |
| `scripts/test-timeout-consistency.ts` | 670 | Test (synthetic; real worker code from `server.ts` with fake processes) |
| `scripts/test-app-interaction-routing.ts` | 196 | Test (synthetic, pure planning functions) |
| `scripts/fakeTextApp.ts` | 251 | Test fixture: a fake application and window used by the suites. Not product code. |
| `KRISHA_STAGE2_IMPLEMENTATION_REPORT.md` | — | This report |

### 2.3 Deliberately not changed

- **No test that existed at HEAD was modified.** Every `test-*.ts` in the modified list above is new; the existing ones are byte-identical to HEAD.
- `src/App.tsx`, `src/agent/bridge.ts`, the permission and safety modules, the keyboard/mouse service modules and `ENFORCED_ROUTES` are untouched.
- The pre-existing untracked `.worktrees/` directory is untouched (§12).
- Line endings: the modified tracked files keep the CRLF working-copy style of this checkout (`core.autocrlf = true`, no `.gitattributes`). New files are LF; Git normalises on add.

---

## 3. What was implemented

### 3.1 UI Automation information per control — IMPLEMENTED · AUTOMATED TEST PASSED · RUNTIME UNVERIFIED (beyond §8.4)

Each element of the foreground window's UI Automation tree now reports:

- `type` (ControlType, e.g. `ControlType.Edit`, `ControlType.Document`), `name`, `id` (AutomationId)
- `bounds` — the screen rectangle in pixels; **absent** when it is empty or could not be read (`propertyError` says so)
- `offscreen`, `enabled` — **absent** when they could not be read (never a made-up `false`)
- `patterns.value` and `patterns.text` — `supported`, `unsupported` or `error` (with the message)
- `content` — **only for editable controls** (`Edit`, `Document`):

| `content.status` | Meaning |
|---|---|
| `ok` / `empty` | The text was really read (`source: text` = TextPattern, `value` = ValuePattern; `truncated` flag). `empty` means the control really is empty. |
| `unavailable` | The control exposes neither pattern. An unavailable property, **not** an empty value. |
| `withheld` (`password`) | A password field is never read. A control that does not say whether it is a password field is treated as one. |
| `skipped` (`read-only`, `read-only-status-unknown`, `text-read-budget`) | Not read on purpose, and it says why. |
| `error` | The pattern is supported but reading it failed (with the message). |

At snapshot level: `truncated` (the element cap of 300 or the 8-second loop budget was reached) and `total` (the real number of descendants).

Bounds on reading: at most 300 elements, 2000 characters per control, 8 controls read per snapshot, an 8-second loop budget. A large document is never collected whole.

**Two defects in the pre-existing script, found by the new tests and fixed:**

1. Windows PowerShell 5.1 **silently swallows an exception thrown by a .NET property getter** — the value is `$null`, even under `$ErrorActionPreference = 'Stop'` (verified live; method calls do throw). The old code turned that `$null` into an empty value, `false` flags or an empty rectangle, so "could not read" looked like "read: empty". Now `$null` always means "could not be read".
2. The read-only attribute was looked up as `TextPattern.ReadOnlyAttribute`, **which does not exist**. A missing static member is silently `$null` in PowerShell, so the lookup always failed: every `Document` was treated as "read-only status unknown" and its text was never read. The real identifier is `TextPattern.IsReadOnlyAttribute`.

**Boundaries kept.** The script still only reads, takes no parameters and performs no input. `/api/computer/uia-snapshot` remains in `ENFORCED_ROUTES` (rate limit → emergency-stop block → permission → audit). Nothing in the permission model changed.

**Privacy.** Text is read only from `Edit`/`Document` controls. The client drops any `content` a server might report for other control types. Read text never enters `visibleText` (what the model is shown) and never enters the episode log; the final message shows at most a 64-character excerpt.

### 3.2 Notepad text-entry workflow — IMPLEMENTED · AUTOMATED TEST PASSED · RUNTIME UNVERIFIED

The request "Open Notepad and type *text*" is carried out by `textEntryRecipe` (§4 has the full flow):

- **Identify and open** the application through the existing authorised mechanism (the Start-menu launch the open-app routine already uses), with bounded waits; a Microsoft Store prompt is recognised and reported.
- **Focus the correct editable control**: the document control is chosen over a field (a readable control first, a `Document` before an `Edit`, then the one holding more text; a disabled control ranks lower), then one click near its top-left corner puts the caret in the text.
- **Enter the text exactly once**: `ctrl+end` first for "type" (append after what is there), `ctrl+a` first for "replace".
- **Obtain independent evidence**: the verifier takes its own fresh read of the document through UI Automation.
- **Compare and report the actual outcome** (§5).

Maximum 500 typed characters in one verified run; a longer or untypable text is refused before anything is touched.

### 3.3 Independent deterministic verification — IMPLEMENTED · AUTOMATED TEST PASSED · RUNTIME UNVERIFIED

See §5 for the mechanism, the rules and the trust boundaries.

### 3.4 Intent routing — IMPLEMENTED · AUTOMATED TEST PASSED

See §6.

### 3.5 Timeout and cancellation consistency — IMPLEMENTED · AUTOMATED TEST PASSED · RUNTIME UNVERIFIED (server side)

See §7.

### 3.6 Never re-run a screen-control run — IMPLEMENTED · AUTOMATED TEST PASSED

`computer.achieve` and `whatsapp.send_file` drive the real mouse and keyboard. A failed or timed-out run may already have clicked or typed, so repeating it would repeat that input. They now refuse a repeat at every layer that used to allow one: the tool's own retry policy (`maxAttempts: 1`, already there), Phase 11 recovery (now `SAFE_STOP`) and Phase 16 replanning (now `not_replannable`). Recovery and replanning behave exactly as before for every other capability.

### 3.7 Not implemented, by instruction

- **Stage 3** (correction-promotion redesign, learned-context planner integration, learning benchmarks, automatic learning retries): nothing.
- **Stage 4** (broad security redesign, WebSocket server): nothing. **No claim of completed live emergency-stop acceptance is made.**
- **Stage 1 Windows OCR acceptance**: still pending; not claimed.
- **No wholesale computer-use redesign.** The vision loop, the other recipes, the driver's action set and the transport are as they were, apart from the timeout and cancellation changes in §7.

---

## 4. Architecture and execution flow

```
user text
  │  src/App.tsx — gate (isComputerAchieveRequest; unchanged)
  ▼
runAgentTask → AgentCore → HeuristicPlanner.classifyComputerAchieveIntent
  │    parseTextEntryGoal(text)  →  step: computer.achieve { goal }
  ▼
ToolRegistry — permission check (screen.observation, mouse.control,
  │            keyboard.control; default-deny; unchanged)
  ▼
computer.achieve.execute ─── per-attempt AbortController (aborted at the step deadline)
  │
  ▼
achieveGoal ─── driver.setAbortSignal(runSignal)
  │
  ├─ recipe match: textEntryRecipe   (needs caps.activeWindow && caps.readContent)
  │     decider   — deterministic, usesModel: false
  │     verifier  — "app-text-content", deterministic
  │     allowVisionFallback: false   → the recipe's outcome is final
  ▼
runGoal loop:   observe → decide → act → observe → … → decide(done) → VERIFY
                (UIA snapshot)  (one action)                (fresh read by the verifier)
```

**What the decider does, in order** (for "Open Notepad and type hello world"):

1. Refuse up front if no text was supplied, or it is untypable or too long. Nothing is touched.
2. Make sure the requested application is in front: `launch`, bounded waits, an optional focus, one more launch — otherwise stop with "did not come to the front".
3. Find an editable text control. None → stop: "I cannot find an editable text control in "…", so nothing was typed". A password field as the only control → stop.
4. If the text is already in the document, do not type it again.
5. One click near the top-left of the control to focus it, inside the screen's bounds.
6. `ctrl+end` for "type" when the document is not empty; `ctrl+a` for "replace".
7. `type` the text — **once**. Remember what the document held before.
8. Two 200 ms settle waits, then `done` — and only if the check passes on a new observation.
9. The runner observes again and runs the verifier, which reads the screen itself.

**What the user is told** (real strings):

| Situation | Message |
|---|---|
| verified | `I typed the text into "Untitled - Notepad" and read the document back: it is what was there before plus the text you asked for, character for character. It reads "hello world".` |
| mismatch | `the text you asked for is in "…", but the document is not what was there before plus that text. You asked for "hello world"; the document shows "helo world"` |
| typed but unreadable | `I typed the text into "…" but could not read it back (…), so I am not going to claim it worked` |
| nothing typed | `I cannot find an editable text control in "…", so nothing was typed` |
| no text given | `you did not say which text to type into Notepad, so nothing was typed` |

---

## 5. Verification mechanism and trust boundaries

### 5.1 Where the evidence comes from

- **Source**: Windows UI Automation — `TextPattern.DocumentRange.GetText`, falling back to `ValuePattern.Current.Value` — read by the fixed script `uia-snapshot.ps1` through the persistent PowerShell worker, returned as one JSON line by `/api/computer/uia-snapshot`.
- **Independence**: the verifier calls `driver.readTextControls()` itself, a new read made **after** the decider's last observation. It does not reuse what the decider saw. The model is not in this path at all: zero model calls, and the vision loop is disabled for this recipe.
- **Pure comparison** (`checkAppText`): the same inputs always give the same outcome, and nothing in it can turn an unreadable document into a match.

### 5.2 Matching rules

| Request | Rule | The document must … |
|---|---|---|
| `replace` | whole | **be** the text |
| `type`, after typing, earlier content known | appended | **be** what it held before **plus** the text |
| `type` before anything is typed, or earlier content unknown | contains | **contain** the text |
| `verify` (nothing was typed in this run) | contains | **contain** the text |

- **exact**: the raw strings satisfy the rule.
- **normalized**: they satisfy it once line endings are equalised (`\r\n`, `\r`, `\n` are all one line break — the keyboard sends Enter and Windows editors report `\r\n`) and trailing whitespace at the very end of the document is ignored. **Nothing else is normalised**: case, spaces and punctuation are significant, so a missing space is a mismatch. The result says when a match was "line endings aside".

The strict "appended" rule is what catches dropped, doubled or stray characters: the text itself being in the document is not enough.

### 5.3 Outcomes — never blended

| Outcome | When | Reported as |
|---|---|---|
| **match** | a rule is satisfied | success, and only through the verifier |
| **mismatch** (`different`) | the document was read and the rule is not satisfied; expected and actual are shown | failure |
| **mismatch** (`empty-document`) | the keystrokes never landed | failure |
| **unverified** (`no-text-control`, `unsupported`, `inaccessible`, `truncated-document`, `no-expected-text`) | the document could not be read back | failure — "not confirmed", never success |

### 5.4 Trust boundaries — what cannot produce a verified success

| Claim | Where it is stopped |
|---|---|
| "The keystrokes were sent" | Not a result. The decider never returns `done` on it; the verifier needs a fresh read that satisfies the rule. |
| The model says `done` | This recipe has no model. In the vision loop a `done` is only checked against the screen (its quote must be on screen), which counts as method `evidence-quote`; at the tool only method `verifier` counts as verified. |
| Model-chosen criteria, a model-written evidence quote | `computer.achieve` returns `fail('verification_failed')`, outcome label `unverified-pass`; `verifyGoal` yields no independent evidence. |
| "The text was already there" | For `type`, the verifier refuses until something was typed in this run: "nothing has been typed in this run yet". |
| A stale observation | The verifier reads the screen itself. |
| A different window | The verifier checks the window title again on its own fresh read. |
| The tool returned `ok` | Agent Core: `verifyStep` fails a success that carries `verified: false`; without `verifyGoal` evidence a completed tool leaves the task `uncertain`, never `pass`. |

Resulting Agent Core mapping (existing logic, now fed honestly): verified → step `completed`, task `pass`, episode `verified: true`. Mismatch or unverified → step `failed`, task `fail`, episode `verified: false`.

### 5.5 What verification does **not** prove

- It proves that the document **as exposed by the application's UI Automation provider** equals the requested text at the moment of the read. It does not prove a file was saved (saving was not requested).
- The window check is a title match — a safeguard, not a security boundary.
- It relies on the application exposing its text through UI Automation. Where it does not, the result is "unverified", never a guess.

---

## 6. Routing changes

One new branch in `classifyComputerAchieveIntent` (`src/agent/planner.ts`), evaluated before the generic "use my computer to …" branch. It calls the recipe's own grammar, so routing and execution cannot drift apart.

Measured before and after with the real gate predicates and the real planner (HEAD export vs working tree):

| Phrase | Before: app gate → plan | Before: runner | Now: app gate → plan | Now: runner |
|---|---|---|---|---|
| "Open Notepad." | agent → `computer.achieve` | `open-app` | unchanged | unchanged |
| "Type this into Notepad." | agent → `computer.achieve` | **no routine: the model loop was asked** | unchanged | `text-entry`; no text supplied, so it asks before touching anything |
| "Write this text in Notepad." | **inline chat → `system.note`** ("Noted, not executable yet") | never reached | agent → `computer.achieve` | `text-entry`; asks which text |
| "Replace the existing text with this." | **inline chat → `system.note`** | never reached | agent → `computer.achieve` | `text-entry` (replace); asks which text |
| "Check whether the text was entered correctly." | **inline chat → `system.note`** | never reached | agent → `computer.achieve` | `text-entry` (verify); reads the document and reports |

The same change covers the phrasings with the words supplied — `Open Notepad and type hello world`, `In Notepad, type hello`, `Type this into Notepad: hello`, `Type "hello world" into Notepad`, `Write hello world in Notepad`, `Replace the existing text in Notepad with hello`, `Check whether the text was typed correctly in Notepad`, `Enter hello in Notepad`, `Put hello in notepad`. All of them had **no routine** at HEAD.

**Unrelated requests keep their route** — verified unchanged: "write a note on typhoid in notepad" → the note workflow; "open notepad and write a note on anemia in it" → the note workflow; "create a txt file named notes.txt with content hello" → the file workflow; "is notepad running" → `application.status`; "close notepad" → `application.close`; reminders, general questions and web search as before.

`src/App.tsx` was not changed. A source-pin test asserts that its send handler still consults the screen-control predicate.

---

## 7. Timeout and cancellation behavior

| Deadline | Before | Now |
|---|---|---|
| Agent Core step timeout for `computer.achieve` | 110 s (90 s + 20 s, written in two places) | `achieveToolTimeoutMs(budget)` = budget + 20 s = **110 s**, derived |
| Goal-runner run budget | 90 s | 90 s; the runner stops **itself** with its own account of the run |
| One vision call | 150 s request timeout, inside a loop allowed 15 minutes | never more than the time **left** in the run budget (a real timer aborts the decider's signal); the 110 s backstop applies only outside a runner |
| UI Automation snapshot | server 20 s, client 20 s (a dead heat) | server 20 s (unchanged) → **HTTP 504**; client backstop 25 s, so the server's honest 504 wins the race; a timeout is **not retried** |
| Input scripts | 20 s; for a `type` action 20 s + 15 ms per character + 5 s | unchanged; a script whose worker timed out or died is **never replayed** |

**The inconsistency removed.** One vision call was allowed 150 seconds and the vision loop 15 minutes, inside a tool that was killed after 110 seconds. Those larger budgets could never be used, and when the tool was killed the run went on driving the desktop with nobody listening for its result.

**Cancellation propagation.** Task signal → per-attempt signal (aborted at the step deadline) → tool → `achieveGoal` → driver (`setAbortSignal`) → every input and read call; `perform` refuses input once the run is stopped. Each decision gets a signal of its own. The emergency stop (HTTP 423) is an abort; the route's rate limit (HTTP 429) is a budget.

**Honest outcomes.** Time budget spent → `budget_exhausted`, "time (90 s)". A decision that used up the time left → `budget_exhausted`, "time for a decision (N s was left)". Cancelled → `aborted`. Step deadline → the Agent Core reports `timeout`, and the step is never `completed`.

**No silent continuation; cleanup.**

- The decision-deadline timer is no longer `unref()`'d. An unref'd timer let the Node process exit without the deadline ever firing.
- `PowerShellWorker`: a killed worker's late `exit` no longer retires the new worker or fails the request running on it; stale output from a retired worker is dropped; no request is left pending.
- Emergency-stop activation ends the input worker, so a script in flight stops sending keystrokes. The interrupted request fails and is not replayed. The worker respawns on the next request.
- The snapshot route answers 504 for a timeout and 503 for a worker failure — distinguishable from "ran and found nothing" (200, `success: false`).

**Before/after evidence for the worker race** (the real worker code from `server.ts`, fake processes; the same script against `HEAD:server.ts` and the working tree):

| | Result |
|---|---|
| HEAD | a timed-out click was **replayed** through the fallback (`resolved fallback-out`); the next request also fell back; the third returned the stale marker of request 2 inside its own output; 3 processes |
| Now | `rejected "PowerShell worker timed out"` (not replayed); then `resolved out-2`, `resolved out-3`; 2 processes |

**Not changed on purpose.** No timeout was raised to hide a failure — the vision timeout was lowered. The user's configuration (`limits.maxMs`) still controls the budget. Other tools' timeouts are untouched. Known remaining limits are in §10.

---

## 8. Tests executed — exact results

### 8.1 Final run — everything below was run against the final working tree

| Check | Result |
|---|---|
| `npm run lint` (= `tsc --noEmit`) | **exit 0**, no output |
| `npm run test:repairs` | **17 / 17 suites passed**, exit 0 (12 existing + 5 Stage 2) |
| `scripts/test-text-entry-verifier.ts` | **46 passed, 0 failed** |
| `scripts/test-uia-element-info.ts` | **27 passed, 0 failed** |
| `scripts/test-completion-integrity.ts` | **16 passed, 0 failed** |
| `scripts/test-timeout-consistency.ts` | **31 passed, 0 failed** |
| `scripts/test-app-interaction-routing.ts` | **30 passed, 0 failed** |
| `scripts/test-uia-snapshot-script.ts` (standalone; needs Windows PowerShell) | **28 passed, 0 failed** |
| `scripts/test-uia-snapshot-encoding.ts` (existing) | 5 checks passed |
| `src/agent/computerUseGoal/test-computer-use.ts` (existing) | 61 checks passed |

(`test-uia-snapshot-encoding.ts` is an existing suite; its first check reads whatever window is in the foreground whenever it runs — see §8.4.)

### 8.2 What the Stage 2 suites cover, and what is real versus fake in them

All six are **synthetic**. None sends a real keystroke, reads the real desktop or calls a model. What each runs for real:

| Suite | Runs for real | Faked | Covers |
|---|---|---|---|
| `test-text-entry-verifier.ts` (46) | the recipe, the goal runner, the comparison | the app/window (`fakeTextApp`), the clock | request grammar; match / mismatch / unverified; the appended rule catching stray characters; opens Notepad, focuses, types once, reads back → verified; dropped characters; missing content; unsupported retrieval; failed read; password-only; app or control unavailable; cut-short snapshot; app never opens; Store prompt; no text given; text already present; replace; verify mode; verifier independence (a stale observation cannot pass it; nothing typed → cannot pass; different window refused); the recipe never hands over to the model loop |
| `test-uia-element-info.ts` (27) | the client normaliser, the driver (injected reader) | the server reply (`fetch` stubbed) | ControlType/name/AutomationId/bounds intact; ValuePattern; TextPattern bounded read; **empty vs unavailable vs withheld/skipped vs failed**; a failed probe is never "unsupported"; an absent property stays absent; privacy (text never in visible text; a button is not a text control); truncated + total; snapshot that ran but found nothing is `null`; HTTP 423 is an abort; refusal distinguishable from timeout; a timeout is never an empty screen; a failed request is "could not look"; cancellation before and during; `readTextControls()` takes a fresh look; every input carries the run's signal; bounded retry for transient failures only |
| `test-completion-integrity.ts` (16) | the tool, the Agent Core, the episode builder | the app, the decider | **tool success without verification ≠ verified success**; **a model claim cannot override the verifier** (a "done" with a quote that is not on screen is rejected; a "done" backed only by the model's quote or criteria is not confirmed at the tool); **missing evidence → honest unverified**; mismatch, missing, unsupported, inaccessible, app/control unavailable; a tool that merely returned `ok` is "uncertain", not "pass"; a `verified:false` success fails its step; a typed-but-unreadable run is never a learned success; the episode holds no screen text |
| `test-timeout-consistency.ts` (31) | the goal runner, the vision adapter, the driver, the tool, the Agent Core, `RecoveryPolicy`, the real `PlanEngine`, and the **real `PowerShellWorker` / `runMouseScript` code extracted from `server.ts`** | processes, clocks (short real timers where stated) | one ladder, every deadline derived; a hanging model call is cut off when the time left is used up and never re-asked; typed vision outcomes (timeout / cancelled / 429 budget); the runner stops itself; cancellation reaches the driver and stops the run; **the step deadline aborts the tool's signal**; **a timed-out screen-control step is never run again** — not by retry, not by recovery, not by replanning; worker: timed-out script not replayed; the killed worker's late exit is harmless; a died script is not replayed; fallback only when the worker could not be used; a stop that kills the worker rejects the script in flight; requests serialized; no unhandled rejection |
| `test-app-interaction-routing.ts` (30) | the client gate predicates, `HeuristicPlanner`, the recipe grammar, `matchRecipe` | nothing is executed | the five task phrases and more phrasings are application interaction; unrelated requests keep their route; a request the recipe refuses is not routed to it; the source pin for `App.tsx` |
| `test-uia-snapshot-script.ts` (28) | **the real shipped `uia-snapshot.ps1` functions, fed through a real `powershell -Command -` worker** | the UI Automation elements (a compiled C# fake) | one line per statement; ASCII code lines; no side effect; every UI Automation member named really exists; one element's type, name, id, rectangle, flags and pattern states; unreadable property reported as such; ValuePattern value and empty; **password never read**; read-only skipped; the **real** read-only identifier; read budget; TextPattern preferred; every-way-fails is an error with a message; bounded reads (`GetText(cap + 1)`, never splitting a surrogate pair); tree walk: element cap, time budget, read budget, broken elements skipped; the real final output line |

`scripts/test-uia-snapshot-script.ts` is not in `npm run test:repairs` because it needs Windows PowerShell. Run it directly:

```
node node_modules\tsx\dist\cli.mjs scripts\test-uia-snapshot-script.ts
```

**No test that existed at HEAD was modified.** Where a new test was wrong, I fixed the test; where it was right and the product was wrong, I fixed the product. The two script defects in §3.1 and the worker race in §7 are products of that.

### 8.3 Existing suites — HEAD versus the working tree

**Method.** The repository has 123 `test-*.ts` files. Six are the new Stage 2 suites (they have no HEAD counterpart) and one, `scripts/test-isolation.ts`, is a helper module that other suites import. Of the remaining 116, **97 were run in both trees** and 19 were not run (last table). Every run was one `node --import tsx <file>` process started by a runner outside the repository, with the tree as working directory: once in a read-only export of HEAD (`git archive HEAD`, unpacked into a temporary folder with a junction to the repo's `node_modules`, so both trees used the same dependencies) and once in the working tree. Compared: the exit code and the exact set of failure lines, with a 300-second limit per run. Before anything was compared, a known-good suite (`scripts/test-outcome-truth.ts`) had to pass in both trees — it did.

**Result: no existing suite behaves differently in the working tree. 0 new failures, 0 fixed, 0 differences.**

| Of the 97 existing suites | Count |
|---|---|
| Pass in both trees | **55** |
| Fail at HEAD and fail **identically** in the working tree | **40** |
| Print a complete all-pass summary and then never exit — in both trees | **2** |

**Pass in both trees (55).** Closest to this work: `test-computer-use` (53 checks), `src/agent/computerUseGoal/test-computer-use.ts` (61), `test-permission-mirror` (8), `test-estop-deactivate` (5), `test-routing-providers` (103), `test-planner-coverage`, `test-goal-planner-integration` (2), `test-outcome-truth` (5), `test-tool-outcomes`, `test-approval-surface` (75), `test-two-command-session` (82), `test-e5-m1` (87), `test-e5-m3` (72), `test-master-spec-foundation` (10), `test-goal-continuity` (163), `test-uia-snapshot-encoding` (5), `test-safety-phase18`, `test-incident-orchestration`, `test-initiation`, `test-screen-routing`, `test-screen-ocr-path`. The other 34: `test-camera-vision`, `test-chat-availability`, `test-context-engine`, `test-context-formatter`, `test-conversation-silence`, `test-e5-h1`, `test-e5-h2`, `test-e5-m2`, `test-google-earth-integration`, `test-identity-step1`, `test-knowledge-graph`, `test-learned-context-sanitizer`, `test-learning-mechanism`, `test-learning-regression`, `test-learning-verification`, `test-live-conversation`, `test-lpv-perf`, `test-lpv-security`, `test-memory-consolidation`, `test-memory-repair`, `test-multimodal-phase14`, `test-office-intents`, `test-offline-vision`, `test-persistence-reliability`, `test-proactive-conversations`, `test-proactive-phase15`, `test-project-briefing`, `test-projects`, `test-publicapis`, `test-score-exam`, `test-self-diagnostics`, `test-semantic-intelligence`, `test-vision-decider-lessons`, `test-vision-live`.

**Fail at HEAD, identically in the working tree — these print their own summary (20 suites; 1 351 checks pass, 155 fail):**

| Suite | At HEAD (export of `3e92b4e`) | Working tree |
|---|---|---|
| `test-route-auth-consistency.ts` | exit 1 — 129 passed, 29 failed | the same summary, the same failing lines |
| `test-intelligence-loop.ts` | exit 1 — 36 passed, 19 failed | the same |
| `test-trust-fixes.ts` | exit 1 — 27 passed, 15 failed | the same |
| `test-routing-phase17.ts` | exit 1 — 110 passed, 13 failed | the same |
| `test-planning-phase16.ts` | exit 1 — 91 passed, 11 failed | the same |
| `test-phase3-workflows.ts` | exit 1 — 104 passed, 10 failed | the same |
| `test-phase3-intelligence-upgrade.ts` | exit 1 — 11 passed, 9 failed | the same |
| `test-vision-phase4.ts` | exit 1 — 88 passed, 8 failed | the same |
| `test-autonomy-phase10.ts` | exit 1 — 39 passed, 7 failed | the same |
| `test-agent-core-episodes.ts` | exit 1 — 19 passed, 6 failed | the same |
| `test-longrun-phase19.ts` | exit 1 — 65 passed, 6 failed | the same |
| `test-recovery-phase11.ts` | exit 1 — 78 passed, 5 failed | the same |
| `test-episode-log.ts` | exit 1 — 31 passed, 4 failed | the same |
| `test-initiation-security.ts` | exit 1 — 8 passed, 4 failed | the same |
| `test-browser-phase8.ts` | exit 1 — 66 passed, 2 failed | the same |
| `test-integration-phase20.ts` | exit 1 — 43 passed, 2 failed | the same |
| `test-research.ts` | exit 1 — 177 passed, 2 failed | the same |
| `test-reliability-acceptance.ts` | exit 1 — 58 passed, 1 failed, 3 unverified | the same (its one failing check: §10, item 12) |
| `test-observation-phase13.ts` | exit 1 — 90 passed, 1 failed | the same |
| `test-system-phase9.ts` | exit 1 — 81 passed, 1 failed | the same |

**Fail at HEAD, identically in the working tree — these end in an uncaught error instead of a summary (20 suites).** For these the comparison also covered the error text and the stack-frame locations.

| Suite | At HEAD (export of `3e92b4e`) | Working tree |
|---|---|---|
| `test-computer-round2.ts`, `test-computer-round3.ts`, `test-computer-round5.ts`, `test-computer-round6.ts`, `test-computer-round7.ts`, `test-computer-round8.ts`, `test-computer-round9.ts`, `test-computer-round10.ts`, `test-computer-d1d2.ts`, `test-computer-critical-repairs.ts` (10 suites) | **cannot load**: `ERR_MODULE_NOT_FOUND` — they import `src/server/powershellWorker`, which does not exist at HEAD | identical |
| `test-computeruse-phase7.ts` | 10 failed-check lines, then exit 1 — `TypeError: Cannot read properties of undefined (reading 'from')` | identical error text and stack locations |
| `test-background-runtime.ts` | 6 failed-check lines, then exit 1 — `TypeError: … (reading 'kind')` | identical |
| `test-memory-phase2.ts` | 6 failed-check lines, then exit 1 — `TypeError: … (reading 'metadata')` | identical |
| `test-agent-core.ts` | 5 failed-check lines, then exit 1 — `TypeError: … (reading 'steps')` | identical |
| `test-keyboard-phase6.ts` | 4 failed-check lines, then exit 1 — `TypeError: … (reading 'steps')` | identical |
| `test-skills.ts` | 4 failed-check lines, then exit 1 — `TypeError: … (reading 'id')` | identical |
| `test-mouse-phase5.ts` | 1 failed-check line, then exit 1 — `TypeError: … (reading 'steps')` | identical |
| `test-tools-phase3.ts` | 1 failed-check line, then exit 1 — `TypeError: … (reading 'steps')` | identical |
| `test-learning-phase12.ts` | exit 1 before any check result — `TypeError: … (reading 'status')` in `src/agent/learning/learningTypes.ts` | identical |
| `test-self-learning.ts` | exit 1 — `AssertionError: universal file verifier marks episode verified` | identical |

**Print an all-pass summary and then never exit — in both trees (2 suites).** Only these two reached the 300-second limit:

| Suite | At HEAD | Working tree | How it was compared |
|---|---|---|---|
| `test-background-voice.ts` | prints `26 passed, 0 failed`, then does not exit | the same | every output line and every stderr line: identical |
| `test-offline-app-instructions.ts` | no failure line, then no exit (its summary line was not captured) | prints `45 passed, 0 failed`, then does not exit | **not run again**, because it launches real applications (§10, item 3). Its module graph is 7 local files and none of them differs between HEAD and the working tree, so this work cannot have changed what it does |

**Not run (19 suites + the helper).** These start the real server or other processes. They are **not** covered by this comparison; their result before and after this work is unknown.

| Suite | Why it was left out (evidence in the file) |
|---|---|
| `test-containment.ts`, `test-exec-gate.ts`, `test-malware-detect.ts`, `test-process-monitor.ts`, `test-reminders.ts`, `test-security-intel.ts`, `test-spf.ts`, `test-e5-h6.ts`, `test-e5-m4.ts` (9) | start the real server (`server.ts`) as a child process; `test-exec-gate.ts` also calls its real `/api/app/launch` route |
| `test-spf-visual.ts`, `test-spf-security-acceptance.ts`, `test-e5-h3.ts`, `test-e5-h4.ts`, `test-e5-h5.ts`, `test-e5-h7.ts`, `test-e5-h8.ts`, `test-lpv-core.ts`, `test-lpv-security-acceptance.ts`, `test-security-persistence-acceptance.ts` (10) | start other child processes |
| `test-isolation.ts` | not a suite: the helper module the server suites import |

The runner, its state files and all outputs are in the temporary folder named in §13. Nothing was written into the repository. What two of the 97 suites did on the real desktop is in §8.4.

### 8.4 Live checks genuinely performed — not acceptance

Read this together with the two disclosures under the table: two **existing** suites, run as part of §8.3, did touch the real desktop. The checks in the table that I designed used only windows and controls I created myself; in them no focus was taken and no keystroke or click was sent.

| Check | Result |
|---|---|
| **The real script, through the real worker mechanism, on a real window of another process** (re-run today against the final script; a self-closing synthetic Win32 window shown without activation) | 8 / 8 checks passed. Completion marker seen, stderr empty, one JSON line, title correct. `total=5`, `elements=4`, `truncated=false`, `error=''`, 268 ms. Every listed element carried its rectangle. |
| — RichEdit document (`RICHEDIT50W`) read from another process | `ControlType.Document`, ValuePattern **and** TextPattern `supported`, `content: {"status":"ok","truncated":false,"source":"text","text":"rich synthetic text"}` — exact |
| — native `EDIT` controls read from another process | **`ControlType.Pane`, both patterns `unsupported`, no content.** Their text is not read on this machine. |
| — password `EDIT` | not listed at all (no accessible name); its text appears nowhere in the answer |
| The real whole script on whatever window was in front (an Explorer window; counts only were recorded) — earlier in this work | 33 descendants → 31 elements, all typed and with bounds, 299 ms, valid JSON, marker seen |
| Direct UI Automation queries, independent of the script — earlier in this work | native `Edit` **in-process** → `ControlType.Edit` with ValuePattern and TextPattern; native `Edit` **cross-process** → `ControlType.Pane` without patterns; `RICHEDIT50W` cross-process → `ControlType.Document` with TextPattern, exact text; .NET Framework WinForms controls → `Pane` in-process and cross-process |
| PowerShell 5.1 semantics the script relies on — probed live | a .NET property-getter exception is swallowed (`$null`); a missing static member is `$null`; `ConvertTo-Json` escapes control bytes; the `-Command -` worker decodes stdin in the OEM code page (IBM437 here) |
| **Real Notepad — one read-only UI Automation query at 21:54 local time of the window the existing suite had opened** (Windows 11 Notepad `Microsoft.WindowsNotepad_11.2609.11.0`; no input, no focus change; only control types, pattern availability and the document **length** were printed — never text) | the editor is `ControlType.Document` (class `RichEditD2DPT`) with **TextPattern and ValuePattern both supported**, read-only attribute `False`, enabled, on screen; 39 descendants; document length 0 (empty). **The read path the verifier needs exists for real Notepad on this machine.** This is not the Stage 2 workflow and not acceptance: nothing was focused, typed or read back as text |

Re-run the first check yourself at any time (it lives outside the repository):

```
powershell -NoProfile -ExecutionPolicy Bypass -File "%TEMP%\krisha-stage2-probe\live-uia-check3.ps1" -ScriptPath "<repo>\src\agent\computerUseGoal\uia-snapshot.ps1"
```

**What two existing suites did on the real desktop.** I found this only afterwards, while auditing the 97 suites of §8.3 for anything that could reach the desktop. Neither suite was written or changed by this work.

| Existing suite | What it really does | When it ran |
|---|---|---|
| `scripts/test-uia-snapshot-encoding.ts` | its first check runs **the real snapshot script on whatever window is in the foreground at that moment**. The test parses the result and discards it; nothing is printed or saved | each time I ran the existing UIA checks during this work (§8.1 lists one such run), and twice in the §8.3 comparison. In the working-tree runs the Stage 2 script was the one reading, so the text of editable controls in the foreground window was read and dropped |
| `scripts/test-offline-app-instructions.ts` | launches the **real Calculator and Notepad** (`appLaunchByName`, which starts both apps), then never exits | at least twice while I was running §8.3: the process list afterwards shows what it started (§10, item 3) |

No keystroke or click came from any of this, and no text of yours was printed, stored or shown to a model. But "nothing on the desktop was read or opened" would be false, so it is not claimed.

### 8.5 Not performed

- Real Notepad through the Stage 2 workflow: focusing it, typing into it, and reading its text back. (It was *opened* by an existing suite, and queried once, read-only — see §8.4.)
- Any real mouse or keyboard input through Krisha's routes.
- The running server's `/api/computer/uia-snapshot` (504 / 503 answers) and `/api/safety/stop/activate` (worker kill) — covered only with the real code and fake processes.
- The live emergency stop. **No claim of completed live emergency-stop acceptance is made.**
- Stage 1 Windows OCR acceptance.

---

## 9. Build and lint results

| Command | Result |
|---|---|
| `npm run lint` (`tsc --noEmit`) | **Passed**, exit 0, no diagnostics |
| `npm run build` | **Passed**, exit 0 — `vite v6.4.3`: 2428 modules, built in 57.39 s; `esbuild`: `dist\server.cjs` 968.6 kb, done in 2302 ms |

Two warnings, both **pre-existing and untouched by this work**:

1. Vite: "Some chunks are larger than 500 kB after minification" (`index-….js` 2,679.95 kB).
2. esbuild: `"import.meta" is not available with the "cjs" output format` at `src/agent/spf/outboundGuard.ts:29`.

There is no separate linter in this repository: `"lint": "tsc --noEmit"` is the configured lint.

---

## 10. Remaining bugs and limitations

Ordered by how likely they are to matter to you.

1. **Legacy `EDIT` and WinForms controls cannot be read from another process on this machine.** UI Automation reports them as `ControlType.Pane` with no text pattern (reproduced with a direct query, independent of the script). Against such an app the routine ends with "I cannot find an editable text control … nothing was typed": honest, but the task does not get done. **Real Notepad is not affected on this machine**: the Windows 11 Notepad here (`11.2609`) exposes its editor as a `ControlType.Document` with TextPattern and ValuePattern (one read-only query, §8.4). Another Notepad version, or another machine, may differ; the diagnostic is §11, step 9. Driving real Notepad — focus, typing, reading real text back — is still RUNTIME UNVERIFIED.
2. **`whatsapp.send_file` — PARTIALLY IMPLEMENTED.** It still reports success (`verified-pass`) when the runner's only backing is a model-supplied evidence quote or model-declared criteria (`verified` is true for the methods `evidence-quote` and `criteria`). `computer.achieve` requires method `verifier`. I left this unchanged because it is a contract accepted in an earlier stage with its own acceptance suite (`scripts/test-reliability-acceptance.ts`: "verified success only after action and on-screen proof"), and changing it is your decision. That suite's WhatsApp section passes before and after (7 pass, 0 fail, 1 unverified — the real-Desktop check); the suite as a whole exits 1 in both trees because of one unrelated check (item 12). If you want the Stage 2 rule applied there too, it is a one-line change in `createWhatsAppSendFileTool` plus an update of that suite's expectation. The replanning risk that would have come with it (a failed send being replanned and sent twice) is already closed by §3.6.
3. **Running an existing suite opened real Calculator and Notepad windows on this desktop. They are still open.** `scripts/test-offline-app-instructions.ts` (unchanged by this work) calls `appLaunchByName('calculator')` and `appLaunchByName('notepad')` from `systemAgentServer.ts`, which starts both apps for real. My scan for suites that start processes missed it, because the launch happens inside an imported function. I ran it as part of the §8.3 comparison. The process list afterwards showed: `CalculatorApp.exe` (PID 10928) and a second `Notepad.exe` (PID 9816) started at 21:39:22 local time — ten seconds after the working-tree run of that suite began — and a `Notepad.exe` window "Untitled - Notepad" (PID 3672) started at 21:31:35, around the end of an earlier attempt of the same comparison; its parent process has exited, so I cannot prove who started it. Its document is empty (length 0). A "Calculator" window frame has existed since 06:49 today, two minutes after boot; I cannot say what opened it. **No keystroke was sent to these windows, nothing was typed into them, and no text was read from them** — only the control types of the Notepad window were queried (§8.4). I left the windows open on purpose: I can identify the 21:39:22 processes as mine by their start times, but not the 21:31:35 Notepad with certainty, and I was not going to close a Notepad window that might be yours. Please close them yourself before §11. After finding this I did not run that suite again.
4. **An input action dispatched right at the deadline may complete on the server.** The client abandons the request, but the PowerShell script already running continues until it finishes or its own route timeout ends it — 20 s for most input, and 20 s + 15 ms per character + 5 s for a `type` action (32.5 s for 500 characters). No further action follows, and nothing is claimed. Only the emergency stop ends a script immediately; I did not add a server-side cancel route, because that would be new transport surface.
5. **The accessible `name` of a control is still reported**, as it always was — it is what screen reading here is built on. For a control that is not recognised as a text control, the name can be its displayed text (a read-only `EDIT`'s caption was visible in my live check). This is not new exposure; the withholding rules apply to the new `content` read.
6. **`click_text` grounding stays disabled** (`clickText: false`). Bounds are now reported, but the click-by-text path was not wired through `perform()`; it remains out of scope.
7. **"Type" falls back to the weaker "contains" rule when the document could not be read before typing**, and the success message then says "contains the text you asked for" instead of "is what was there before plus the text". Honest, but weaker.
8. **Window identity is a title match** (`includesCI(title, label)`): a safeguard, not a security boundary. If no control has usable bounds, no focus click is made and keystrokes go to whatever has focus in the allowed window.
9. **The request grammar is fixed and English.** App names are one to three plain words, with the aliases the open-app routine already had. Other phrasings keep their previous route.
10. **Episode logs of failed tasks carry no outcome label** (pre-existing: the runner result is captured only for completed or uncertain steps). Not an integrity issue — nothing is claimed — but the label is missing.
11. **Ordinary (non-screen) tools that time out are still retried once by Phase 11 recovery.** Pre-existing behaviour, unchanged and pinned by a test. The tool's signal is now aborted at the deadline, which is new.
12. **Pre-existing failing tests — nothing was done about them.** 42 of the 97 existing suites that can run without the server do not pass at HEAD, and do not pass in the working tree in exactly the same way (tables in §8.3): 20 suites report **155 failed checks** between them (the largest: `test-route-auth-consistency.ts` 29, `test-intelligence-loop.ts` 19, `test-trust-fixes.ts` 15); 8 print failed checks and then die with an uncaught `TypeError`; 2 more end in an uncaught error (`test-learning-phase12.ts`, `test-self-learning.ts`); **10 cannot load at all** because they import `src/server/powershellWorker`, a module that does not exist at HEAD (`test-computer-round2/3/5/6/7/8/9/10`, `test-computer-d1d2`, `test-computer-critical-repairs`); 2 never exit (item 14). I did not modify any of them to pass. One of them needs your decision: the single failing check of `scripts/test-reliability-acceptance.ts` ("multi-step completion: AgentCore runs ordered steps and completes") expects a two-step task whose tools merely returned `ok` — with no independent evidence — to end as `completed`. The Agent Core ends it `uncertain`, at HEAD and now. That is the behaviour Stage 2 asks for (§5.4), so I left the code and the test as they are; in my reading it is the test's expectation that conflicts with the rule, not the code.
13. **Nineteen existing suites were not run at all** (table at the end of §8.3) because they start the real server or child processes; `test-exec-gate.ts` among them calls the real app-launch route. Their result before and after this work is unknown.
14. **Two existing suites never exit** — `test-background-voice.ts` (prints `26 passed, 0 failed`) and `test-offline-app-instructions.ts` (prints `45 passed, 0 failed`). The same at HEAD. Run them under a timeout or they hang forever.

---

## 11. Runtime checks still required — live Windows acceptance

**Before you start:** close the Calculator and Notepad windows that are open now (§10, item 3) — step 1 assumes no Notepad is running. Then rebuild and **restart the server and the app**. The UI Automation script is read once when it is first used, and the server code is loaded at start, so a running instance still has the old versions. Grant the three permissions when asked (`screen.observation`, `mouse.control`, `keyboard.control`); nothing happens without them.

| # | Step | What to look for |
|---|---|---|
| 1 | Close Notepad. Ask: **"Open Notepad and type hello world"** | Notepad opens; `hello world` appears **once**; the reply contains `I typed the text into` … `and read the document back` and `hello world`; the task ends as completed/verified, not uncertain. |
| 2 | With that Notepad still open, ask: **"Type this into Notepad: second line"** | The text is appended directly after the existing text, with no line break inserted (the document reads `hello worldsecond line`); the reply says `what was there before plus the text you asked for`. |
| 3 | Ask: **"Replace the existing text in Notepad with fresh text"** | The document is exactly `fresh text`; the reply says `I replaced the text`. |
| 4 | With Notepad in front, ask: **"Check whether the text was entered correctly."** | Nothing is typed. The reply reports what the document holds, and says it cannot confirm without the expected text. |
| 5 | Ask: **"Type this into Notepad."** (no text) | Nothing is typed. The reply asks which text. |
| 6 | Ask: **"Open Notepad and type …"** with more than 500 characters | Refused up front, with the limit stated; nothing is typed. |
| 7 | Ask for an app that is not installed: **"Open KrishaNoSuchApp and type hello"** | Gives up after two launch attempts and bounded waits, well inside the time budget, with "did not come to the front"; nothing is typed anywhere; the step is not completed. |
| 8 | **Mismatch path** (optional; needs an app that alters typed text, e.g. one with autocorrect) | Reported as a mismatch with expected and actual shown; never a success. |
| 9 | **Diagnostic if step 1 says "cannot find an editable text control"**: with Notepad in front run `powershell -NoProfile -ExecutionPolicy Bypass -File src\agent\computerUseGoal\uia-snapshot.ps1` | Look for an element with `"type":"ControlType.Document"` (or `ControlType.Edit`) and `"content":{"status":"ok"`. If the editor appears as `ControlType.Pane`, the platform does not expose it (limitation 1 in §10) — please send me that JSON line (it contains the window's text, so check it first). |
| 10 | **Emergency stop during a run**: start step 1 again and activate the stop while Notepad is opening | Input stops at once; the step is not completed; the task is not re-run; in Task Manager no `powershell.exe -Command -` child of the server keeps typing. A new worker appears on the next request. |
| 11 | **Timeout honesty**: watch a run that cannot finish (step 7) | The reply is the runner's own account ("did not come to the front", or "ran out of time" for a run that uses its budget), not a generic step timeout. The step itself never lasts longer than 110 s. |
| 12 | **No repeat**: make a run fail (step 5 or 7) and check the task/episode log | Exactly one `computer.achieve` attempt; no recovery retry, no replanned retry. |
| 13 | **Unrelated requests**: "write a note on typhoid in notepad", "is notepad running", "close notepad" | The note workflow, `application.status` and `application.close` as before. |
| 14 | **Stage 1 Windows OCR acceptance** | Still pending; not covered by this stage. |

The nineteen suites listed at the end of §8.3 — the ones that start the real server or child processes — can be run as part of acceptance if you want them. Two of the suites that *were* run deserve care if you re-run them: `test-offline-app-instructions.ts` opens Calculator and Notepad and never exits, and `test-uia-snapshot-encoding.ts` reads whatever window is in front. Neither is an acceptance step.

---

## 12. Confirmation — pre-existing working-tree changes preserved

- **Recorded at the start of the Stage 2 work:** branch `main`, HEAD `3e92b4e`, nothing staged, no stash, and one pre-existing untracked entry — `.worktrees/`, which holds the registered worktree `idle-time-speech` (`94727dc`, branch `feature/idle-time-speech`). It is not part of this work.
- **Verified now:** `.worktrees/` is still untracked and untouched. Every modified tracked file (the 15 in §2.1) carries only Stage 2 changes. The 9 new files in §2.2 are all Stage 2 files.
- **No reset, clean, checkout, stash, revert, delete, overwrite or discard was performed.** No file outside §2 was written, modified or deleted in the repository. Test runs created no files in the working tree: after the last run, a file-time scan of the repository found only this report written since the final verification, and Git status lists exactly the files in §2 plus the pre-existing `.worktrees/`.
- **Outside the repository the comparison did leave traces, which is why §10, item 3 exists:** Calculator and Notepad windows opened by an existing suite are still open on the desktop, and every probe file is in the temporary folder named in §13.
- Worktrees are as they were: `Krisha-AI` [`main`], `.worktrees/idle-time-speech` [`feature/idle-time-speech`], `Krisha-AI-cu` [`feature/computer-use-achieve`]. The stash list is empty.

---

## 13. Confirmation — no Git operations

- **Nothing was staged, committed, pushed, pulled, fetched, merged or rebased.** No branch was created, checked out or changed. HEAD is still `3e92b4e583e566ba14f059b898e794b329a5b9f7` and `origin/main...HEAD` is 0 / 0.
- The index is unchanged (`git diff --cached` is empty).
- Git was used **read-only**: `status`, `diff`, `rev-parse`, `rev-list`, `log`, `show`, `stash list`, `worktree list`, `config --get`, and `git archive HEAD` — whose output was written **outside** the repository, to a temporary folder used only for the before/after comparison.
- All probe, comparison and log files from this work live in that temporary folder, `C:\Users\Expert\AppData\Local\Temp\krisha-stage2-probe\`. Nothing in it is part of the deliverable.
- `npm run build` rewrote `dist/` (ignored by Git), as any build does.

**You inspect, you run the live acceptance, you commit.**
