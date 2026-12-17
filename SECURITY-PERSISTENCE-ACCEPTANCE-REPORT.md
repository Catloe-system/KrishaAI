# Security and Persistence Acceptance Report

Date: 2026-12-17
Scope: Krisha existing safety, permission, process-monitor, initiation, audit,
shutdown and recovery systems. All security gates were preserved.

## Defects found and fixed

1. **Model could deactivate the emergency stop.**
   `src/agent/safety/safetyTools.ts` exposed `activate: false` to the agent and
   called `emergencyStop.deactivate()`. The tool now refuses deactivation with
   `permission_denied`; only the operator recovery path can clear a stop.
   Evidence: `test-safety-phase18.ts` failed before the fix (61/1), passes after
   (62/0). `test-e5-m1.ts` source assertion failed before, passes after (87/0).

2. **Stop-blocked action could report the wrong reason.**
   `src/agent/safety/safetyGate.ts` checked permissions before the emergency
   stop. A side-effecting action during a stop with a missing grant reported
   "missing permission" instead of the stop. The stop check now runs first, so
   the actual blocking reason is reported.

3. **Process monitor could arm duplicate workers.**
   `src/agent/processmonitor/processMonitor.ts`:
   - The stale-heartbeat watchdog killed the worker, whose close callback also
     scheduled a re-arm, creating two recovery timers and two workers.
   - `start()` did not clear a pending recovery timer from a previous failed
     run.
   - `stop()` emitted a stopped audit on every call (double stop / shutdown +
     exit handler).
   Fixes: lifecycle invalidation before kill, single pending recovery timer,
   `start()` clears old timers and workers, factory errors resolve boot
   failure, and `stop()` is audit-idempotent.

4. **Server-revoked permissions could be silently restored.**
   - `serverSafety.ts`: `revokeSession` is now sticky, removes scoped grants for
     that permission, and is persisted with an integrity hash in the protected
     store (`session-revocations.json`). Automatic `grantSession` (no explicit
     operator flag) is refused while revoked. A corrupt revocation file fails
     closed for the mirrorable interactive domains.
   - `server.ts`: `/api/permissions/session` returns `stillRevoked`; a revoked
     permission is restored only with `explicit: true`.
   - `src/agent/bridge.ts` / `src/agent/permissionConfirmation.ts`: automatic
     mirrors do not request explicit grants; operator approval sends
     `explicit: true`; if the server withholds a grant, the client revokes its
     local permission instead of pretending it is granted.

## Verification evidence (run on this machine)

| Suite | Result |
| --- | --- |
| `npx tsc --noEmit` | exit 0 |
| `scripts/test-security-persistence-acceptance.ts` (new) | 65 passed, 0 failed |
| `scripts/test-safety-phase18.ts` | 62 passed, 0 failed |
| `scripts/test-e5-m1.ts` | 87 passed, 0 failed |
| `scripts/test-permission-mirror.ts` | 8 checks passed |
| `scripts/test-process-monitor.ts` | 105 passed, 0 failed (includes real WMI worker + real server restart on isolated port/store) |
| `scripts/test-persistence-reliability.ts` | 53 passed, 0 failed |
| `scripts/test-reliability-acceptance.ts` | 59 passed, 0 failed, 4 UNVERIFIED (summary printed; the process kept an open handle and did not self-exit, so the runner timed out after printing the full summary) |
| `scripts/test-initiation.ts` | 97 passed, 0 failed (run before this change set; initiation code was not changed in this round) |

### Requirement coverage

- **Automatic recovery from temporary failures**
  - Verified: process monitor re-arms after boot failure, stale heartbeat and
    worker crash; keeps slow recovery after retry budget; single worker at a
    time. Initiation SSE retries past old cap, caps backoff at 60 s and resets
    after `ready`. Quiet-hours deferral waits to quiet end. Wake-word cursor
    resets after recognition restart.
- **Revoked permissions are never silently restored**
  - Verified: immediate deny after revoke (gate + server enforcement 403);
    automatic grant refused; scoped grants cannot satisfy revoked; revocation
    survives a fresh-process restart; explicit operator grant restores; bridge
    auto-mirror revokes local state when the server withholds a grant.
- **Emergency stop blocks and stays until authorized recovery**
  - Verified: gate blocks side effects with the stop reason, read-only work
    continues; model deactivation refused; server route returns 423
    `emergency_stop_active`; credential-less recovery refused; wrong credential
    does not lift stop; correct credential recovers; ACTIVE / CREDENTIALED /
    INACTIVE states survive fresh-process restart.
- **No duplicate background workers or sessions**
  - Verified: process monitor max concurrent workers = 1; old recovery timer
    superseded by manual start; initiation client `start()` twice opens one
    stream; concurrent duplicate initiation record executes once; real server
    restart scenario in `test-process-monitor.ts` (11b).
- **Audit records intact and verifiable**
  - Verified: audit hash chain verifies at boot and in a fresh process; tampering
    one record makes `verifyAuditChain` fail and report the broken line;
    restored chain verifies again; blocked stop actions and recovery events are
    recorded.
- **Shutdown, recovery, restart**
  - Verified: graceful shutdown on signal calls teardown once, ignores repeated
    signal, and exits 0 even if teardown throws; recovery persistence and
    server restart covered above. Live app server was not stopped/restarted
    during this run.
- **Blocked or interrupted tasks report the actual reason**
  - Verified: gate stop reason, revocation reason, missing permission, unknown
    permission fail-closed, server 423/403 structured errors, process monitor
    `healthReason`, initiation skipped/ack reason. Existing Phase 18 suite
    covers task cancellation status and audit reason.

## Unverified / limits (explicit)

- **UNVERIFIED**: live Krisha server on port 3000 was not stopped, restarted or
  emergency-stopped by this run. The running app must be restarted to load the
  latest code.
- **UNVERIFIED**: real desktop action, real browser UI permission revocation,
  real microphone/wake-word and real WhatsApp sends were not exercised.
- **UNVERIFIED**: multiple browser tabs/windows connected at once were not
  tested for duplicate initiation sessions (single-client idempotence and
  server-side lease/ack are tested).
- **UNVERIFIED**: process kill/crash between shutdown teardown steps on a real
  Windows session was not simulated.
- **UNVERIFIED**: audit tamper detection is tamper-evident for same-user local
  processes, not tamper-proof (documented module boundary); the production
  store was not tampered.
- A full security guarantee is not claimed. Evidence above is for the tested
  mechanisms and isolated stores; `test-e5-m4.ts` has pre-existing route-list
  drift for newer POST routes (not changed by this work).
