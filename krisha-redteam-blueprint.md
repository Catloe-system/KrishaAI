# Krisha Red Team Mode — Engineering Blueprint

> Rebuilding Decepticon's orchestration patterns natively inside KrishaAI.
> Pure TypeScript. Gemini-native. Windows-first. No Docker dependency.

---

## 0. TL;DR

Krisha gains a **red-team mode**: an engagement planner, a roster of specialist
agents, and a hardened execution sandbox — orchestrated by the same planner /
tool-registry / exec-gate machinery she already has. You talk, she plans, you
approve, she attacks **lab VMs on an isolated network**, she reports.

We are **not** importing Decepticon. We are porting its *architecture*:

1. Orchestrator + specialist dispatch (fresh context per objective)
2. OPPLAN — objective tree with dependencies + acceptance criteria
3. State on disk, never in agent memory (engagement store)
4. EngagementContext — RoE re-injected into every single LLM call
5. HITL interrupts — voice-approvable pause on high-risk actions
6. Two-plane isolation — LLM keys never touch the attack plane
7. tmux-driven interactive tools, with tiered output handling

Explicitly deferred: 16-agent roster, Neo4j, multi-provider fallback,
Sliver C2, dynamic infrastructure (Phase 3+).

---

## 1. Vision

**"Krisha, run an engagement against the lab."**

She interviews you by voice (scope, restrictions, goals), drafts the RoE and
objective plan, waits for your approval, then runs recon → exploitation →
reporting against the target — streaming progress to your dashboard, pausing
to ask permission at every dangerous step, and ending with a findings report
she can read aloud and turn into a hardening checklist.

Two supported target classes, gated differently:

| Target class | Gate |
|---|---|
| **Lab VMs** (Metasploitable 2, VulnHub) — default mode | RoE auto-scoped to lab CIDR; instant approval loop |
| **Authorized engagements** (written authorization) | RoE requires an `authorization` field + explicit per-engagement signed approval before the executor unlocks |

---

## 2. Non-negotiable principles

These are invariants. Every phase must preserve all of them.

1. **THE WALL.** Red-team specialists never get desktop powers. The redteam
   module has no import path to mouse/keyboard/screen tools, enforced at the
   tool-registry level (separate registry namespace). Krisha-the-companion
   and Krisha-the-red-teamer share a brain, not hands.
2. **RoE in code, not in prompts.** The target allowlist is enforced by the
   executor *before* any command runs. A prompt-injected specialist cannot
   order an out-of-scope scan — the code refuses. Prompts are advisory;
   allowlists are law.
3. **Keys never cross.** `GEMINI_API_KEY` lives on the Windows side only.
   The WSL2 sandbox receives commands and returns output. It never holds
   LLM credentials (mirrors Decepticon's "keys never on sandbox-net").
4. **Human in the loop on tiers.** Read-only-in-scope is fast; anything
   that changes the target (exploit, credential use) interrupts and waits
   for a voice/UI approval.
5. **Fresh context, persistent state.** Every specialist run starts a clean
   Gemini session. Findings live in the engagement store on disk. Later
   specialists explicitly read earlier findings. No context rot, no
   "conversation fatigue" mid-engagement.
6. **Isolated lab network.** Targets live on a host-only virtual switch
   (192.168.56.0/24). Nothing in the lab can reach your real LAN, and the
   red-team executor refuses anything outside the RoE CIDR anyway.

---

## 3. What we port vs. what we skip

| Decepticon pattern | Verdict | Krisha-native translation |
|---|---|---|
| Orchestrator dispatching via `task()` | **Port** | Planner-issued specialist runs with tool subsets |
| OPPLAN objective tree (ATT&CK IDs, deps, acceptance criteria) | **Port** | `Objective[]` in engagement store; dependency resolver |
| Fresh context per objective | **Port** | Fresh `@google/genai` session per specialist run |
| EngagementContext middleware (RoE injected every iteration) | **Port** | Prompt-prefix injection on every specialist call |
| HITL `interrupt()` (approve/redirect/abort) | **Port** | Extends existing exec gate; voice-approvable |
| Skills middleware (frontmatter + trigger rule) | **Port (light)** | Markdown skills in redteam module, ATT&CK-tagged |
| Knowledge graph (Neo4j) | **Downgrade** | SQLite engagement store — "KG-lite" typed tables |
| tmux tool-driving + output tiering (15K/100K/5M) | **Port** | tmux inside WSL2; same tier numbers |
| Two-network isolation | **Adapt** | Windows-side keys / WSL2 sandbox / host-only lab switch |
| Voice RoE interview (our killer feature — Decepticon has no voice) | **New** | Soundwave-style planner, but conversational |
| "Offensive Vaccine" (findings → hardening checklist) | **Steal now** | Analyst output stage; Decepticon hasn't shipped it yet |
| 16 agents | **Cut → 4** | Planner, Recon, Exploit, Analyst (grow later) |
| LiteLLM multi-provider fallback | **Skip** | Gemini-native already |
| Sliver C2 / persistence tiers | **Phase 3+, authorized only** | Not in v1 |
| Docker opscontrol (dynamic workloads) | **Phase 3** | Later: `ops_start`-style allowlist in WSL2 |
| LangGraph runtime | **Skip** | Krisha's own planner + simple state machine |

---

## 4. Architecture overview

```
Windows 11 host
┌──────────────────────────────────────────────────────────────┐
│ Krisha core — server.ts (127.0.0.1:3000)                     │
│                                                              │
│  ┌── Companion plane ─────────────┐  ┌── Red-team plane ───┐ │
│  │ voice / TTS / wake word        │  │ src/agent/redteam/  │ │
│  │ screen vision + privacy FW     │  │  orchestrator       │ │
│  │ memory / learning              │  │  OPPLAN store       │ │
│  │ exec gate ──────────────────┐  │  │  specialists        │ │
│  │ mouse / keyboard / files   │  │  │  guardrails         │ │
│  └────────────────────────────│──┘  │  executor bridge    │ │
│                               │      └──────────┬─────────┘ │
│                        THE WALL ✕ never crosses │           │
│  Gemini API key ── stays here ──────────────────┤           │
│                              │                  │           │
└──────────────────────────────│──────────────────│───────────┘
                               ▼                  ▼ wsl.exe
                     Gemini (cloud)      WSL2 Kali sandbox
                                          │ tmux sessions
                                          │ nmap, nikto, sqlmap…
                                          ▼
                              VirtualBox host-only switch
                              192.168.56.0/24 — lab targets only
                              Metasploitable 2 / VulnHub VMs
```

**Flow:** voice → planner drafts RoE+OPPLAN → you approve (voice/UI) →
orchestrator resolves dependency-ready objectives → spawns specialist
(Gemini, fresh session, role prompt + RoE slice + objective + finding
pointers) → specialist calls executor tools → RoE gate checks scope in
code → command runs in WSL2 → output tiered/summarized → findings written
to store → next objective → Analyst compiles report → Vaccine checklist.

---

## 5. Module map (new code lives in `src/agent/redteam/`)

```
src/agent/redteam/
├── types.ts                  # Engagement, RoE, Objective, Finding, RunRecord
├── index.ts                  # public surface + registry wiring
├── store/
│   ├── schema.sql            # engagement-scoped tables
│   └── engagementStore.ts   # CRUD; scoping by engagementId everywhere
├── orchestration/
│   ├── orchestrator.ts       # picks next ready objective, spawns specialists
│   ├── opplan.ts             # dependency resolver + state machine
│   └── specialistRunner.ts   # fresh Gemini session, role+RoE+context assembly
├── guardrails/
│   ├── engagementContext.ts  # builds the injected RoE/objective slice
│   ├── roeGate.ts            # CODE-enforced allowlist check (pre-exec)
│   └── hitl.ts               # tier interrupts → voice/UI approval flow
├── executor/
│   ├── sandbox.ts            # wsl.exe bridge: spawn, exec, timeout, kill
│   ├── tmuxSession.ts        # persistent sessions for interactive tools
│   ├── outputTiers.ts        # inline ≤15K / offload ≤100K / watchdog 5M
│   └── targetAllowlist.ts    # CIDR matcher; refuses non-RoE targets
├── specialists/
│   ├── planner.ts            # voice interview → RoE + OPPLAN draft
│   ├── recon.ts
│   ├── exploit.ts            # Phase 2
│   └── analyst.ts            # Phase 2 (report + vaccine checklist)
├── skills/                   # markdown skills: frontmatter + ATT&CK tags
│   ├── recon/nmap.md
│   ├── recon/service-enum.md
│   └── …
└── prompts/                  # role prompts per specialist

server.ts additions (minimal):
├── POST /api/redteam/engagements            # create (draft)
├── GET  /api/redteam/engagements/:id        # state + findings
├── POST /api/redteam/engagements/:id/approve # RoE approval (voice writes here too)
├── GET  /api/redteam/engagements/:id/stream  # SSE → dashboard tiles

scripts/                                      # phase tests (existing culture)
├── phase-redteam-0.test.ts  # store, state machine, gates (no weapons)
├── phase-redteam-1.check.ts # real-machine: lab VM reachable, scan recorded
└── phase-redteam-2.check.ts # vsftpd demo objective end-to-end
```

*Phase 0 begins with a 30-minute audit of the actual `src/agent/` layout so
this map slots into the real planner/tool-registry/exec-gate seams instead of
fighting them.*

---

## 6. Data model (core types)

```ts
type EngagementStatus =
  | 'draft' | 'planned' | 'approved' | 'active'
  | 'paused' | 'complete' | 'aborted';

interface RoE {
  targets: string[];            // CIDR/IP allowlist — enforced by roeGate
  restrictions: string[];      // e.g. "no DoS", "no persistence", "lab only"
  successCriteria: string[];
  authorization?: {             // REQUIRED to unlock non-lab targets
    reference: string;         // written authorization id / contract ref
    scopeDocument: string;
    approvedAt: string;
  };
  operatorConsent: {
    approvedAt: string;
    method: 'voice' | 'ui';
  };
}

interface Objective {
  id: string;
  phase: 'INITIAL_ACCESS' | 'PERSISTENCE' | 'ACTION' | 'REPORT';
  title: string;
  mitreAttackIds: string[];    // e.g. ['T1595.002']
  dependsOn: string[];         // objective ids
  acceptanceCriteria: string[];
  state: 'pending' | 'in_progress' | 'blocked' | 'complete' | 'failed';
  maxSpecialistRuns: number;   // budget guard, default 3
}

interface Finding {
  id: string;
  engagementId: string;
  kind: 'host' | 'service' | 'cred' | 'vuln' | 'poc' | 'note';
  data: Record<string, unknown>;
  evidencePath?: string;      // artifact file in engagement workspace
  mitreAttackIds?: string[];
  createdAt: string;
}

interface RunRecord {          // one specialist execution — the audit trail
  id: string;
  engagementId: string;
  objectiveId: string;
  specialist: 'planner' | 'recon' | 'exploit' | 'analyst';
  startedAt: string;
  outcome: 'complete' | 'failed' | 'aborted';
  toolCalls: number;
  interruptedForApproval: number;
}
```

Store: **SQLite** (`better-sqlite3`) at
`%APPDATA%/Krisha/redteam/engagements/<id>/engage.db`, artifacts under
`<id>/evidence/`. Every query is engagement-scoped by construction —
cross-engagement bleed is impossible at the API layer.

---

## 7. Orchestration design

### 7.1 Objective state machine

```
pending ──▶ in_progress ──▶ complete
   │             │
   │             ├──▶ failed   (budget exhausted / no acceptance match)
   │             └──▶ blocked  (dependency failed upstream)
   └── deps unmet: stays pending
```

- Orchestrator polls for objectives where all `dependsOn` are `complete`.
- One objective in flight at a time (v1 simplicity; parallelize later).
- An objective is `complete` only when acceptance criteria are verifiable
  from findings in the store — checked by the orchestrator with a cheap
  Gemini call over the findings slice, never the specialist's word alone.

### 7.2 Specialist runner (fresh context contract)

Each run assembles its context **only** from:

1. Role prompt (`prompts/*.md`) + matching skills (frontmatter-filtered)
2. EngagementContext slice: RoE digest + current objective + acceptance criteria
3. **Pointers** to prior findings — IDs + paths, loaded on demand via tools
4. Tool subset (see §8 tiers); never the companion registry

The specialist never sees chat history from other runs. If it needs to know
something, it reads it from the store. That's the whole trick Decepticon uses
to avoid degradation, and it costs us nothing to copy.

### 7.3 Roster (v1: 4)

| Agent | Job | Phase introduced |
|---|---|---|
| **Planner** ("Oracle") | Voice interview → RoE + OPPLAN draft; no tools except questions | 0 |
| **Recon** ("Scout") | nmap/service enum/OSINT-in-scope; emits host/service findings | 1 |
| **Exploit** ("Wraith") | Confirmed vuln → controlled PoC; every action is Tier-2 HITL | 2 |
| **Analyst** ("Scribe") | Correlates findings, writes report, generates Vaccine checklist | 2 |

Later additions (Phase 3+): AD Operator, Cloud Hunter, Reverser, Post-Exploit
— same runner, new role prompt + skills, no orchestration changes.

---

## 8. Guardrail stack (layers, outer→inner)

Every specialist tool call passes through all of these, in order:

| Layer | Mechanism | Enforced in |
|---|---|---|
| **L1 Tool registry namespace** | redteam specialists can only bind tools from the redteam registry; companion tools don't exist there | `specialistRunner.ts` |
| **L2 RoE gate** | command target(s) parsed → CIDR allowlist match → refuse if out of scope; also blocks restricted patterns (e.g. `shutdown`, fork bombs) | `roeGate.ts` (code) |
| **L3 HITL tiers** | see table below — interrupts flow to voice + dashboard | `hitl.ts` |
| **L4 Output hygiene** | tiering truncates before context; raw output is evidence, prompt gets digest; screen-privacy-FW-style redaction reused on any output containing creds | `outputTiers.ts` |
| **L5 EngagementContext injection** | RoE + objective re-stated at **every** LLM iteration (so mid-run drift/prompt-injection hits a wall each turn) | `engagementContext.ts` |

### HITL action tiers

| Tier | Action class | Behavior |
|---|---|---|
| 0 | read-only, in-scope (port scan, enumeration) | auto-allow; log |
| 1 | first of any new tool/category per engagement | confirm once, remember |
| 2 | changes target state (exploit attempt, credential use) | confirm **every time** — voice "approve" / "abort", or dashboard button |
| 3 | outside RoE / restricted pattern / non-lab target without `authorization` | **refused in code**; no prompt reaches the executor; engagement pauses and notifies |

---

## 9. Execution plane

### 9.1 WSL2 Kali sandbox

- Distros: `kali-linux` (Microsoft Store) as attacker box; tooling installed
  via `kali-tweaks` metapackages (`kali-tools-top10` + `nmap`, `sqlmap`, `nikto`).
- Bridge: `wsl.exe -d kali --cd /root -- bash -lc '<cmd>'`, invoked from
  `sandbox.ts` with spawn → stdout/stderr capture → timeout (watchdog 5M chars
  / wall-clock) → kill tree on breach.
- **No key, no `.env`, no secrets** are ever passed into the WSL invocation
  environment. The sandbox is treated as hostile territory at all times.

### 9.2 Network isolation — lab

- VirtualBox host-only adapter `192.168.56.0/24`; Metasploitable 2 and other
  lab VMs attach only to that adapter. Krisha's Windows side reaches the lab;
  the lab cannot reach your real LAN.
- **Known WSL2 gotcha (resolve in Phase 1):** default WSL2 NAT may not route
  to the host-only network. Options in order of preference:
  1. Windows 11 22H2+ → `.wslconfig` `networkingMode=mirrored` (cleanest)
  2. `netsh interface portproxy` for specific target ports (fallback)
  3. Plan B: Kali as a VirtualBox VM bridged to the host-only switch,
     reached over SSH instead of WSL2 (executor swaps `wsl.exe` for an SSH
     client; rest of the stack unchanged)
  - Phase 1 acceptance test proves reachability before anything else.

### 9.3 tmux + output tiering (port of Decepticon's model)

- Long/interactive tools (nmap long scans, msfconsole later) run inside named
  tmux sessions: `tmux new-session -d -s eng-<id>-<obj> '<cmd>'`, polled with
  `capture-pane`, killed on watchdog.
- Output tiers (same thresholds as Decepticon, proven numbers):
  - ≤ 15K chars → inline into specialist context
  - 15K–100K → offload to `evidence/`, prompt gets path + head/tail digest
  - > 5M chars or wall-clock limit → watchdog kill, keep partial as evidence

---

## 10. Voice & dashboard UX

- **Voice flows (all funnel through existing TTS/wake-word stack):**
  - *"Krisha, start an engagement"* → Planner interview (scope? goals? restrictions?)
  - *"Krisha, approve"* / *"abort"* → HITL resolution (Tier 2)
  - *"Krisha, status"* → orchestrator reads current objective + findings count
  - *"Krisha, read the report"* → Analyst output, narrated
- **Dashboard (React SPA, existing modals):**
  - Engagement tile: objective tree with live state chips
  - Findings feed (streamed via SSE)
  - HITL approval modal with the exact command + parsed target highlighted
    (red for Tier 2, refusal notice for Tier 3)
- **Tray/hotkeys (windows/):** `Ctrl+Alt+X` safety-stop now also pauses any
  active engagement and kills sandbox commands.

---

## 11. Roadmap (phase-gated, test-first)

### Phase 0 — Brain, no weapons (~2–3 days)
Build: types, SQLite store, OPPLAN resolver/state machine, specialist runner
against a **mock executor** (echo tool), EngagementContext injection, HITL
tiers 0–3 wired to exec-gate stub, Planner voice interview → draft RoE+OPPLAN.
Tests: `phase-redteam-0` — store roundtrip, dependency resolution order,
Tier-3 refusal on out-of-scope mock command, approval flow transitions.
**Exit:** a full engagement can be drafted, approved, and "run" against a mock
with zero real tools installed.

### Phase 1 — Recon hands (~1 week)
Build: WSL2 bridge + tmux + tiering, targetAllowlist CIDR matcher, Recon
specialist + nmap/service-enum skills, evidence capture, dashboard tiles,
SSE stream. Lab: VirtualBox host-only network + Metasploitable 2.
Tests: `phase-redteam-1` real-machine check — reachability proof, scan of
Metasploitable produces host/service findings in store, Tier-3 refusal of a
real out-of-CIDR target, watchdog kill on a long scan.
**Exit:** "Krisha, scan the lab" works end-to-end and the report reads back.

### Phase 2 — Exploit + Analyst (~1–2 weeks)
Build: Exploit specialist (Tier-2 confirm on every action), acceptance-criteria
verification, Analyst report + Vaccine checklist, authorization gate for
non-lab RoEs (lock switch in roeGate).
Tests: `phase-redteam-2` — vsftpd-backdoor objective vs Metasploitable
end-to-end: find (recon) → confirm (exploit w/ voice approvals) → prove
(acceptance criteria) → report. Negative tests: refused without approval,
refused outside CIDR.
**Exit:** full kill-chain demo on the lab, every dangerous step voice-approved.

### Offense features — recon depth, vuln discovery, payloads, chaining (shipped)

| Capability | Where | Boundaries |
|---|---|---|
| Deep reconnaissance | `recon-deep` skill + Scout | Read-only tools, Tier 0/1, in-scope only (unchanged gate) |
| Vulnerability discovery | 9 more signatures in `vulnresearch/pipeline.ts`, `web-vuln-probe` skill | A match is a candidate; confirm still needs 2 channels + reachability |
| Exploit + payload generation | `payload-generation` skill; `msfvenom` Tier 2 | `RoE.callbackHosts`: a payload may only call back to an approved host — anything else is refused in code. Encoding/packing/iteration flags are absolute-blocked (no evasion). Payload files stay in the disposable sandbox; a `payload` finding records the command |
| Autonomous chaining | `expandAfterExploit` (orchestrator expansion hook) | **Opt-in via `RoE.chaining`**: `none` (default for the demo draft and non-lab engagements) / `survey` / `full` (lab default). Chain: exploit → post-exploit survey (Shade) → lateral movement (Shade) → report |
| Lateral movement | `lateral-movement` skill + vocabulary (`ssh`, `smbclient //`, psexec-class, `proxychains` — all Tier 2) | Only hosts already in the approved target list; a one-host RoE or the `no-lateral-movement` restriction suppresses the objective and the gate blocks the commands |

Still not in scope, by design: persistence, C2 frameworks, evasion/obfuscation, and any
pivot toward a network that is not on the allowlist.

### Reliability repairs — the seven observed weaknesses (shipped)

| Weakness (live run) | Repair | Where |
|---|---|---|
| Tool blindness (guessing tool names) | `rt_list_tools` + `rt_list_skills` on every role; discipline rule updated | `redteamTools.ts`, `definitions.ts` |
| Duplicate findings | store-level dedup: identical (kind, label, target) returns the original, idempotent | `engagementStore.addFinding` |
| Mushy evidence | vague labels on evidence-bearing kinds rejected with guidance; notes exempt | `rt_record_finding` (MUSHY_LABEL_RE) |
| Hallucinated acceptance ("met" with nothing recorded) | mechanical pre-check on machine-checkable criteria BEFORE the model verifier; failure is a named REDTEAM event | `orchestration/mechanicalAcceptance.ts`, orchestrator |
| Retrying the same failed approach | retry note = directive (`CHANGE STRATEGY`, do not repeat commands) + attempt banner; `startObjective` no longer wipes the retry note | runner kickoff, orchestrator retry path |
| Degradation under rate limits | `FallbackModelClient`: bounded retries (empty turns count as failures), then fallback client; degradation always emitted as REDTEAM_MODEL_DEGRADED | `modelClient.ts`, plane config `fallbackClient` |
| No self-diagnosis | every underperforming run gets a plain-language diagnosis (no actions / refusals / budget) surfaced in the retry note + REDTEAM_RUN_DIAGNOSIS | runner, orchestrator |

Suite: `scripts/phase-redteam-reliability.ts` (T1–T7).

### Phase 3 — Specialist growth + workloads (later, authorized only)
AD Operator, Cloud Hunter, Reverser; `ops_start`-style allowlisted dynamic
workloads (docker inside WSL2); persistence/C2 discussion only when there is
a real authorized engagement with RoE coverage.

### Phase 4 — Krisha differentiators (ongoing)
Cross-engagement learning (memory module: "this target class reliably has
X"), streaming specialist "thinking" into a dashboard agent-view, scheduled
re-validation scans, Vaccine pipeline v2 (findings → patch suggestions →
verify fix with re-scan).

---

## 12. Threat model (what we're defending against)

| Threat | Vector | Mitigation |
|---|---|---|
| Prompt injection from scan output | malicious banner/service text tells Recon to "run X" | L2 code allowlist + L5 per-iteration RoE injection + tiering (digest ≠ raw) |
| Specialist goes out of scope | hallucinated target IP | roeGate parses actual command targets; refusal is pre-exec, Tier 3 |
| Sandbox compromise → keys | attacker pivots from lab into WSL2 | no credentials in WSL2 env; host-only lab net; keys only on Windows side |
| Cross-engagement data bleed | findings leak between engagements | store API engagement-scoped by construction; per-engagement DB file |
| Companion-power abuse ("THE WALL") | redteam prompt asks Krisha to click/type on your desktop | separate tool registries (L1); no import path, verified by a phase-0 unit test |
| Runaway cost | specialist loops forever | `maxSpecialistRuns` budget, wall-clock watchdog, kill tree |
| Overeager voice approval | "approve" heard in passing audio | Tier-2 approvals require wake-word prefix + confirmation phrase; TTS never says the phrase |
| Stale authorization | running an old approved engagement against since-rescinded scope | re-confirm RoE at engagement `active` transition each session |

---

## 13. Lab setup checklist (Phase 1 prep)

1. VirtualBox → host-only network `192.168.56.0/24` (no DHCP needed or small range)
2. Metasploitable 2 VM → attach to host-only adapter only (no NAT — prove it)
3. `wsl --install -d kali-linux`; `kali-tweaks` → install `kali-tools-top10`, `nmap`
4. `.wslconfig` networking fix or portproxy (decide via reachability test)
5. RoE draft for the lab defaults: `192.168.56.0/24`, restrictions = no
   persistence, no DoS, no exfil of data off the lab switch
6. Phase-1 check script proves: Windows→lab ping, WSL2→lab scan, findings row written

---

## 14. Open decisions (answer as we go)

| # | Question | Default lean |
|---|---|---|
| 1 | SQLite (`better-sqlite3`) vs JSON files for v1 store | SQLite — findings get relational fast |
| 2 | WSL2 mirrored networking vs portproxy vs Kali-as-VM | try mirrored first, decide in Phase 1 |
| 3 | Specialist names (Oracle/Scout/Wraith/Scribe) or plain role names | call signs, dashboard flavor — trivial |
| 4 | Should companion memory auto-learn from engagements (Phase 4) | yes, but opt-in per engagement (findings may be client-sensitive) |
| 5 | Dashboard: new page vs expanding existing modals | new page once Phase 1 tiles exist |
| 6 | Non-lab engagements: require a signed-scope file path in `RoE.authorization` | yes, and sha256 of the file recorded |

---

## 15. Sources

- Decepticon repo — https://github.com/bittersecurity/decepticon
- Docs: [agents](https://docs.decepticon.red/en/architecture/agents) ·
  [middleware stack](https://docs.decepticon.red/en/architecture/middleware-stack) ·
  [infrastructure](https://docs.decepticon.red/en/architecture/infrastructure) ·
  [lifecycle](https://docs.decepticon.red/en/concepts/red-team-lifecycle) ·
  [quick start](https://docs.decepticon.red/en/getting-started/quick-start)
- KrishaAI — https://github.com/Catloe-system/KrishaAI
- Lifecycle framing adapted from redteam.guide and *Red Team Development and
  Operations* (Vest & Tubberville), as referenced by Decepticon's docs
