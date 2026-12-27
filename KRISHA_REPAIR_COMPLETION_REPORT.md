# Krisha repair report

## Scope and result

This is a partial implementation. The functional changes below have synthetic coverage. Live Windows screen reading and supervised interaction remain unverified. The existing roadmap is unchanged.

The supplied brief lists the R, M and L findings as unnumbered bullets. The IDs below follow their order in the brief. R-14 has no corresponding bullet.

## Finding reconciliation

Status describes the current repair scope. **Partial** means PARTIALLY_FIXED. **Open** means STILL_PRESENT. Changes are listed where made. Test names refer to the evidence section.

| ID | Reported issue | Status | Implementation and evidence | Remaining limitation |
|---|---|---|---|---|
| D-01 | Chat and agent disconnected | Partial | Existing routing in `App.tsx`, `bridge.ts`; shared memory intake added | Full chat routing acceptance unverified |
| D-02 | Step count treated as success | Partial | Changed `agentCore.ts`, `types.ts`, tool verifiers and event consumers; outcome tests | Multi-step goals without a goal verifier remain uncertain |
| D-03 | Readable desktop content unreliable | Partial | Changed `screenObserver.ts`, `screenTools.ts`; screen-routing test | OCR, shared capture and live reading remain unverified |
| D-04 | Learning does not reliably improve behavior | Partial | Changed learning gates and bridge regression monitoring; regression test | No end-to-end corrective-plan benchmark |
| D-05 | User memory mixed with history | Fixed | Changed `memoryBridge.ts`, `memoryService.ts`, `memoryStore.ts`, learning mirrors and memory UI; memory test | Existing records remain stored and are filtered |
| D-06 | Stale tests and reports | Partial | Added runner, updated graph and learning fixtures and this report | Other historical suites remain unreconciled |
| R-01 | Inline chat routing | Partial | Existing agent delegation plus shared memory intake in `App.tsx` | No live chat acceptance |
| R-02 | Auto vision selection | Fixed | `ScreenObserver.getCurrentState` selects configured cloud when online and available; screen-routing test | No live provider call |
| R-03 | Planner gates and truncation | Partial | `HeuristicPlanner.makePlan` and core preflight reject unclassified, oversized and unavailable plans; planner test | Coverage remains heuristic |
| R-04 | Weak verification | Partial | `taskGoalEvidence`, goal verifiers, episode and graph gates; outcome and graph tests | More capability-specific verifiers needed |
| R-05 | Shared screen stream dependency | Open | Capture architecture remains unchanged in this pass | Permissioned capture integration and supervised acceptance needed |
| R-06 | Duplicate computer implementation | Open | Runtime remains `computerUseGoal` | Legacy-suite migration incomplete |
| R-07 | Context fails to reach planner | Partial | Core preserves recalled context; learning integration test checks tool context | Planning use of all relevant context unverified |
| R-08 | Scripted model fallback | Fixed | `server.ts`, `chatAvailability.ts`, `App.tsx`; simulated provider failure | Full endpoint acceptance unverified |
| R-09 | Response modes too restrictive | Partial | `server.ts` uses complexity-sensitive generation settings | Prompt mode separation incomplete |
| R-10 | Fragmented model catalog | Open | Existing catalog retained | Unified catalog and grounding reconciliation remain |
| R-11 | Chat bypasses knowledge pipeline | Partial | Shared correction and memory intake in `App.tsx` and `memoryBridge.ts` | Full knowledge consolidation parity unverified |
| R-12 | Nickname recall | Fixed | Explicit address-name storage and supersession in `memoryService.ts`; three restart runs | Settings-name precedence remains unresolved |
| R-13 | Stale tests and reports | Partial | Runner and refreshed fixtures | Legacy suites remain outside the runner |
| R-14 | No issue supplied | NOT_APPLICABLE | No separate fourteenth R bullet was provided | Requires source finding |
| M-01 | Task history shown as memory | Fixed | `isUserMemory`, memory view and session task tab; memory test | Session task history only |
| M-02 | Unverified outcomes create success records | Partial | Core, episode, graph and learning gates; outcome and graph tests | Legacy records retained |
| M-03 | Second admission filter rejects extracted facts | Fixed | Typed extraction candidates in `server.ts`, `memoryTypes.ts`, `rememberExtracted`; memory test | Extracted facts remain unconfirmed |
| M-04 | Missing provenance | Fixed | Structured task memory, formatted chat context and UI metadata; memory test | Older records may lack confirmation |
| M-05 | Separate correction paths | Partial | `recordUserInput` used by chat and agent; memory test | Later corrected-plan effectiveness unverified |
| M-06 | Future schema overwritten | Fixed | `MemoryStore.load` blocks writes on unsupported payload; memory test | Migration remains necessary to edit |
| M-07 | Workflow records in user memory | Fixed | Removed workflow mirrors; filtered existing records; memory test | Existing data preserved |
| M-08 | Index-based edits and incomplete deletion | Partial | `MemoryModal.tsx` and `App.tsx` use IDs, export and deletion scope notice | Deletion does not cascade to lessons or task records |
| M-09 | Browser/server memory fragmentation | Open | Existing client-owned store retained | No synchronization contract implemented |
| L-01 | Tool outcome payload mismatch | Fixed | `toolOutcomeName` and bridge consumers; tool-outcomes test | Tool success remains separate from goal verification |
| L-02 | Corrections permanently block promotion | Open | Unverified corrections still block promotion | Explicit correction verification lifecycle needed |
| L-03 | Failures do not change plans | Partial | `agentCore.ts` stops repeated identical tool failures; planner-coverage test | No correction candidate or automatic replanning |
| L-04 | Regression checks not executed | Partial | Bridge calls `checkRegression` on terminal events; regression test | Session evidence only, no candidate replay |
| L-05 | Fragmented learning lifecycles | Partial | Removed memory mirrors, strengthened promotion gate | Workflow, skill and server stores remain distinct |
| L-06 | Weak steps accepted as skills | Partial | Exclude note/report steps; require independent state-changing evidence | Limited goal verifiers constrain promotion |
| L-07 | Chat corrections miss learning | Partial | Existing chat enqueue and shared memory intake retained | Verified correction-to-plan loop unproven |
| L-08 | Irrelevant learning retrieval | Open | Existing retrieval retained | Relevance benchmark needed |
| L-09 | No demonstrated learning improvement | Open | Regression test covers promotion and demotion | Baseline versus learned effectiveness benchmark remains |

## Implementation summary

- Goal verification now requires a capability-specific independent result. Execution success, self-reports, notes and reporting steps cannot establish completion. Uncertain tasks emit `TASK_UNCERTAIN`. Screen goal claims based on model-selected criteria or quotes cannot establish independent success.
- Planning rejects unknown required tools and oversized plans before execution. Three recent identical tool failures stop another attempt for the same goal for ten minutes. This is a blocker, without automatic correction or replay.
- Memory records retain source and confidence. Explicit address names survive restart. User memory excludes task episodes, workflow mirrors and defaults. The UI uses record IDs, offers a user-memory export and shows session task history separately.
- Unsupported memory schemas are preserved and writes blocked. Existing task and memory stores were not deleted. Extraction supplies typed candidates while retaining the legacy string response for compatibility.
- Tool outcome consumers use the emitted tool field. Procedural learning requires independent state-changing evidence. Promotion requires recent verified episodes, and regression monitoring can demote a promoted skill.
- Chat returns an explicit unavailable response after provider exhaustion. Screen auto selection uses the configured provider when online and reports unreadable local pixel observations.
- Existing permission and privacy mechanisms were left in place. Their acceptance was not tested in this pass.

### Files

The final Git status below lists all changed and untracked files, including pre-existing work. The repair code is primarily in `src/agent/agentCore.ts`, `types.ts`, `events.ts`, `bridge.ts`, `planner.ts`, the computer goal tool, vision observer/tools, project tool verifier, memory services and modal, learning service/gate/episode logger, skill engine, knowledge indexer, and their lifecycle consumers. Chat changes are in `server.ts`, `src/App.tsx` and `src/agent/routing/chatAvailability.ts`. The runner and test fixtures are under `scripts/` and are exposed by `npm run test:repairs`.

## Test evidence

The functional runner uses synthetic data and the actual application modules. It does not start a live model, capture a real screen or operate a desktop. Its output is in [the recorded test output](.krisha-functional-test-results.txt).

| Command or suite | Exit | Result | Environment |
|---|---:|---|---|
| `npm run test:repairs` | 0 | 12 suites passed, 0 failed | Synthetic unit and integration |
| `test-memory-repair.ts` | 0 | 3 restart runs plus schema, history and correction checks passed | In-memory storage |
| `test-chat-availability.ts` | 0 | Success and provider failure passed | Injected provider |
| `test-screen-routing.ts` | 0 | Provider routing and unreadable result passed | Synthetic frame |
| `test-tool-outcomes.ts` | 0 | Success and failure events passed | Synthetic tools |
| `test-outcome-truth.ts` | 0 | 5 passed, 0 failed | AgentCore with fixtures |
| `test-planner-coverage.ts` | 0 | Three request shapes, missing-tool blocker and repeated-failure blocker passed | Planner and synthetic tools |
| `test-goal-planner-integration.ts` | 0 | 2 passed, 0 failed | Simulated goal runner |
| `test-project-briefing.ts` | 0 | Passed | Synthetic project storage |
| `test-learning-verification.ts` | 0 | 21 passed, 0 failed | Synthetic storage |
| `test-learning-regression.ts` | 0 | Promotion and demotion checks passed | Synthetic episodes |
| `test-learning-mechanism.ts` | 0 | 47 passed, 0 failed | Temporary isolated storage |
| `test-knowledge-graph.ts` | 0 | 96 passed, 0 failed | Synthetic graph |
| `npm run lint` | 0 | Type checking passed | Build check |
| `npm run build` | 0 | Production build passed with bundle-size and CommonJS warnings | Build check |

Suite names in the table are under `scripts/`. Suites without assertion counts report pass/fail through their exit status. The planner blocker test was also run separately after its final change with `npx --no-install tsx scripts/test-planner-coverage.ts` and exited 0. Real desktop and security acceptance were not run. The runner excludes those checks.

## Capability acceptance

| Capability | Evidence and limits |
|---|---|
| Screen reading | Provider selection and unreadable handling simulated. Three real seeded items were not verified. |
| Computer interaction | Goal planner simulated. No supervised Notepad interaction was performed. |
| Observe–act–verify | Independent evidence gate tested with fixtures. Live Windows verification remains open. |
| Main chat-to-agent routing | Existing delegation retained. Full UI acceptance remains open. |
| Planner coverage | Required examples and blockers tested with synthetic tools. General semantic coverage remains heuristic. |
| Memory recall and provenance | Three isolated restart runs passed. Existing settings-name conflicts remain unresolved. |
| Correction persistence | Shared intake and recall tested. A corrected future plan has not been demonstrated. |
| Failure learning | Identical recent tool failures stop another attempt. No verified correction is generated. |
| Tool selection | Outcome events tested with registered fixture tools. |
| Skill promotion and regression | Synthetic promotion and demotion passed. No live replay of candidate workflows was performed. |
| Model failure honesty | Provider failure simulated; endpoint integration not tested live. |
| Security acceptance | Not run. Existing protections were not independently verified. |

## Remaining work

The brief is not fully complete. Shared capture and OCR, supervised Windows acceptance, migration of legacy computer-use tests, broader goal verifiers, a corrective-plan effectiveness benchmark, correction verification, model catalog consolidation, and a browser/server memory ownership contract remain open. Session task history is not a replacement for the durable episode store. User-memory deletion leaves lessons and task records unchanged.

For supervised acceptance, use an explicitly selected screen surface containing three synthetic items. Confirm each extracted item and test an unreadable surface. With explicit permission, enter a supplied sentence into Notepad and inspect the actual text before accepting success. Stop if capture is unavailable. No live actions were performed in this pass.

## Git preservation snapshot

Branch: main. HEAD: 3702fa439a3eb1b9140eb0fb5618befbb84c78a4. No commits, pushes, pulls, resets or staging were performed. The status includes pre-existing modifications and untracked files.

### Status

     M KRISHA_CAPABILITY_MAP.md
     M PROJECT_SPEC.md
     M RUN_REPORT.md
     M STATUS.md
     M package.json
     M scripts/test-knowledge-graph.ts
     M scripts/test-learning-mechanism.ts
     M scripts/test-planning-phase16.ts
     M server.ts
     M src/App.tsx
     M src/agent/agentCore.ts
     M src/agent/bridge.ts
     M src/agent/computerUseGoal/achieve.ts
     M src/agent/computerUseGoal/actions.ts
     M src/agent/computerUseGoal/computerAchieveTool.ts
     M src/agent/computerUseGoal/computerUseTypes.ts
     M src/agent/computerUseGoal/krishaDriver.ts
     M src/agent/events.ts
     M src/agent/knowledge/knowledgeIndexer.ts
     M src/agent/learning/episodeLog.ts
     M src/agent/learning/index.ts
     M src/agent/learning/learningService.ts
     M src/agent/learning/learningStore.ts
     M src/agent/learning/skillPromotionGate.ts
     M src/agent/longrun/longRunManager.ts
     M src/agent/memory/consolidation/consolidationEngine.ts
     M src/agent/memory/memoryBridge.ts
     M src/agent/memory/memoryService.ts
     M src/agent/memory/memoryStore.ts
     M src/agent/memory/memoryTypes.ts
     M src/agent/multimodal/multimodalService.ts
     M src/agent/observation/adaptiveObserver.ts
     M src/agent/planner.ts
     M src/agent/planning/index.ts
     M src/agent/proactive/proactiveContext.ts
     M src/agent/proactive/proactiveService.ts
     M src/agent/projects/index.ts
     M src/agent/projects/projectTools.ts
     M src/agent/research/researchService.ts
     M src/agent/routing/index.ts
     M src/agent/routing/modelProfiles.ts
     M src/agent/skills/skillEngine.ts
     M src/agent/types.ts
     M src/agent/vision/screenObserver.ts
     M src/agent/vision/screenTools.ts
     M src/components/MemoryModal.tsx
     M src/components/SettingsModal.tsx
    ?? .krisha-functional-test-results.txt
    ?? .worktrees/
    ?? DESIGN_SYSTEM.md
    ?? KRISHA_REPAIR_COMPLETION_REPORT.md
    ?? desktop.ini
    ?? scripts/run-functional-repairs.ts
    ?? scripts/test-chat-availability.ts
    ?? scripts/test-goal-planner-integration.ts
    ?? scripts/test-learning-regression.ts
    ?? scripts/test-memory-repair.ts
    ?? scripts/test-outcome-truth.ts
    ?? scripts/test-planner-coverage.ts
    ?? scripts/test-project-briefing.ts
    ?? scripts/test-screen-routing.ts
    ?? scripts/test-tool-outcomes.ts
    ?? src/agent/learning/learningFileAdapter.ts
    ?? src/agent/projects/projectBriefing.ts
    ?? src/agent/routing/chatAvailability.ts
    ?? src/components/SystemStatusPanel.tsx

### Tracked diff summary

     KRISHA_CAPABILITY_MAP.md                           |  43 ++
     PROJECT_SPEC.md                                    | 728 +++++++++++++++++++++
     RUN_REPORT.md                                      | 148 +++++
     STATUS.md                                          |  32 +
     package.json                                       |   3 +-
     scripts/test-knowledge-graph.ts                    |   7 +
     scripts/test-learning-mechanism.ts                 |  22 +-
     scripts/test-planning-phase16.ts                   |  18 +-
     server.ts                                          | 163 +++--
     src/App.tsx                                        |  56 +-
     src/agent/agentCore.ts                             | 133 +++-
     src/agent/bridge.ts                                |  43 +-
     src/agent/computerUseGoal/achieve.ts               |  11 +-
     src/agent/computerUseGoal/actions.ts               |  17 +-
     src/agent/computerUseGoal/computerAchieveTool.ts   |  16 +-
     src/agent/computerUseGoal/computerUseTypes.ts      |  18 +-
     src/agent/computerUseGoal/krishaDriver.ts          |   6 +
     src/agent/events.ts                                |  14 +
     src/agent/knowledge/knowledgeIndexer.ts            |   6 +-
     src/agent/learning/episodeLog.ts                   |   5 +-
     src/agent/learning/index.ts                        |   2 +-
     src/agent/learning/learningService.ts              |  43 +-
     src/agent/learning/learningStore.ts                |  43 --
     src/agent/learning/skillPromotionGate.ts           |  22 +-
     src/agent/longrun/longRunManager.ts                |   1 +
     .../memory/consolidation/consolidationEngine.ts    |   2 +-
     src/agent/memory/memoryBridge.ts                   | 180 +----
     src/agent/memory/memoryService.ts                  |  78 ++-
     src/agent/memory/memoryStore.ts                    |  28 +-
     src/agent/memory/memoryTypes.ts                    |  27 +
     src/agent/multimodal/multimodalService.ts          |   1 +
     src/agent/observation/adaptiveObserver.ts          |   1 +
     src/agent/planner.ts                               |  36 +-
     src/agent/planning/index.ts                        |   1 +
     src/agent/proactive/proactiveContext.ts            |   2 +-
     src/agent/proactive/proactiveService.ts            |   1 +
     src/agent/projects/index.ts                        |   2 +
     src/agent/projects/projectTools.ts                 |  25 +-
     src/agent/research/researchService.ts              |   2 +
     src/agent/routing/index.ts                         |   1 +
     src/agent/routing/modelProfiles.ts                 |   6 +-
     src/agent/skills/skillEngine.ts                    |  38 +-
     src/agent/types.ts                                 |  30 +-
     src/agent/vision/screenObserver.ts                 |  10 +-
     src/agent/vision/screenTools.ts                    |   9 +-
     src/components/MemoryModal.tsx                     |  74 ++-
     src/components/SettingsModal.tsx                   |  34 +
     47 files changed, 1735 insertions(+), 453 deletions(-)
