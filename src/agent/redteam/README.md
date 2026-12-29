# Red Team Plane (Phase 0)

Krisha's red-team mode, rebuilt from [Decepticon](https://github.com/bittersecurity/decepticon)'s
orchestration architecture — natively, in TypeScript, on Krisha's own primitives.
Design doc: [`krisha-redteam-blueprint.md`](../../krisha-redteam-blueprint.md) (repo root).

**Status: Phase 0 complete — the brain ships and is tested (10/10) with ZERO
real tooling. The WSL2/Kali hands activate in Phase 1.**

## What shipped

| Piece | File(s) | Decepticon pattern ported |
|---|---|---|
| Engagement/RoE/objective types | `types.ts` | OPPLAN, RoE, HITL tiers |
| State-on-disk store | `store/engagementStore.ts` | one dir per engagement; JSON files (see note) |
| Target allowlist + RoE gate | `guardrails/targetAllowlist.ts`, `guardrails/roeGate.ts` | scope enforced IN CODE, fail-closed |
| EngagementContext | `guardrails/engagementContext.ts` | RoE + objective re-injected EVERY model iteration (L5) |
| HITL interrupt flow | `guardrails/hitl.ts` | approve / deny (redirect) / abort |
| Output tiering | `executor/outputTiers.ts` | 15K inline / 100K offload / 5M watchdog |
| Executors | `executor/mockExecutor.ts`, `executor/sandboxExecutor.ts` (Phase 1) | tmux-style tool driving via WSL2 |
| Specialists | `specialists/` — Oracle (planner), Scout (recon), Wraith (exploit), Scribe (analyst) | fresh context per objective |
| Gated tools | `tools/redteamTools.ts` (`rt_exec`, `rt_record_finding`, …) | everything through the gate |
| Orchestrator | `orchestration/orchestrator.ts` | independent acceptance verification — never the specialist's word |
| OPPLAN resolver | `orchestration/opplan.ts` | dependency order, blocked propagation, budgets |
| HTTP surface | `src/server/redteamRouter.ts` + server.ts mount | operator-gated `/api/redteam/*` |

## THE WALL (read this first)

The red-team plane gets a **dedicated `ToolRegistry`**. Companion tools
(mouse, keyboard, filesystem, browser) are not filtered out — **they were
never registered in it**. There is no import path from a specialist to
Krisha's desktop powers. `T6` in the phase test asserts this.

Second invariant: the RoE allowlist is enforced by `roeGate.ts` in code,
*before* any command reaches an executor. Prompts are advisory; allowlists
are law. Out-of-scope targets, persistence patterns, DoS, exfiltration and
sandbox-escape attempts (`/mnt/c`, `.env`, `API_KEY`, `wsl.exe`) are Tier-3
refused with no operator override possible in v1.

## Run the phase check

```bash
npx tsx scripts/phase-redteam-0.ts
```

No network, no WSL2, no API key needed — everything runs against the
scripted model client + mock executor. Exit 0 = green.

## Server wiring (already in place)

- `server.ts` mounts `createRedTeamRouter()` at `/api/redteam`, **after**
  the ENFORCED_ROUTES middleware.
- Every side-effecting red-team route is in `ENFORCED_ROUTES` with
  permission `redteam.engagement` (default-DENY, new domain added to
  `ALL_PERMISSIONS`), emergency-stop blocked, rate-limited 10–30/min.
- HITL interrupts surface at `GET /api/redteam/approvals/pending` and are
  answered at `POST /api/redteam/approval/decision` — the Phase 2 voice flow
  ("Krisha, approve") resolves this same queue.

## Deviation from the blueprint

Store is JSON-per-engagement, not SQLite: one directory per engagement
gives *stronger* isolation against cross-engagement bleed and zero native
dependencies on Windows. The `EngagementStore` interface is the stable
seam — a SQLite implementation can drop in later without touching callers.

## Phase 1 checklist (next)

1. `wsl --install -d kali-linux`; `kali-tweaks` → install `kali-tools-top10`.
2. VirtualBox host-only network `192.168.56.0/24` + Metasploitable 2.
3. Resolve WSL2→host-only routing (`.wslconfig networkingMode=mirrored`
   first; `netsh portproxy` fallback; Kali-as-VM over SSH as plan B — the
   `ExecutorBridge` interface already abstracts this).
4. `scripts/phase-redteam-1.check.ts`: reachability proof, real scan,
   Tier-3 refusal against a real out-of-CIDR target, watchdog kill.
