# SPF and LPV Security Assessment

Date: 2026-12-17
Scope: existing SPF (Security Protection Framework) and LPV (Local Privacy Vault) subsystems.
Status: hardening complete for confirmed defects listed below; all changes are uncommitted.

---

## 1. Executive summary

The existing architecture was preserved:

- **SPF** remains the egress authority: `ScreenPrivacyFirewall`, endpoint gates, global outbound transport guard, and SPF audit.
- **LPV** remains the retention/retrieval authority: encrypted vault in the protected E5 store, DPAPI key wrap, account-SID binding, approval challenges, single-use fill grants, and LPV audit chain.
- No duplicate security system was introduced. No authentication, authorization, encryption, emergency-stop, or operator-approval check was removed or weakened.

Confirmed defects fixed:

1. **SPF fetch Request-body bypass** — `fetch(new Request(url, { body: secret }))` was screened only by URL/headers; the body was not screened.
2. **SPF node:http split-write bypass** — the guard screened on the first `write()`, so a secret written in a later chunk could leave unscreened.
3. **SPF JSON fail-open on unscannable payloads** — JSON beyond depth 8, beyond 2000 strings, or containing a string >512 KB was returned unscanned and could produce `ALLOW`.
4. **SPF outbound scan-window truncation** — non-bulk fetch/node:http bodies larger than the 256 KB scan window were only partially scanned; bytes beyond the window were not screened.
5. **LPV/browser stop race** — `browserStop()` could return while a browser still listened on CDP port 9223, allowing the next fill to reach a page from the previous browser session. Also, an old browser's `exit` handler could clear a newly launched browser's state.
6. **Emergency-stop temporary grants** — activating/arming the stop did not revoke outstanding temporary server-scoped grants, and an LPV fill grant issued before a stop could remain valid after a short stop + recovery.
7. **LPV challenge-approved fill state check** — the queued fill callback now re-checks stop, lock, and writable-environment state after waiting in the serialization queue.
8. **Test harness defect** — the missing `scripts/lib/spfLiveServer.ts` helper was recreated so the live SPF suites can run against an isolated server process. Isolation env keys now apply last, and stop has a fallback kill.
9. **SPF fetch failure retry fail-open** — a network rejection from the screened fetch retry used the original unscreened `init`; screening errors and unreadable Request bodies also fell back to the original request. Screening errors and unreadable Request bodies now fail closed, and the real fetch call is outside the screening catch so it is never retried.
10. **SPF node:http screening error fallback** — non-SPF screening errors were swallowed and the request proceeded unscanned. Only malformed-URL errors fall through; other screening errors fail closed before end.
11. **LPV stale challenge approvals** — pending or approved save/fill challenges created before an emergency stop could be approved or redeemed after recovery. Challenges now store the stop generation and are invalidated by stop + recovery.

New acceptance suites added:

- `scripts/test-spf-security-acceptance.ts` — **67 passed, 0 failed**
- `scripts/test-lpv-security-acceptance.ts` — **102 passed, 0 failed**

Note: `scripts/test-spf-visual.ts` still reports **110 passed, 3 failed** in the server-side visual OCR endpoint path. Those failures predate this work and are documented in `SECURITY-SYSTEM-PHASE-F-REPORT.md` as user-owned WIP. They are fail-closed (endpoint returns block instead of redacted image), not fail-open.

---

## 2. Changes made

| File | Change | Security effect |
|---|---|---|
| `src/agent/spf/firewall.ts` | `inspectJsonPayload` now marks a blocked reason when JSON exceeds max depth, string budget, or max scan string size; returns BLOCK verdict. | Removes fail-open on unscannable JSON. |
| `src/agent/spf/outboundGuard.ts` | Fetch wrapper reads a Request-object body via `clone().text()` when `init.body` is absent, screens it, and rewrites/blocks it. | Closes Request-body bypass. |
| `src/agent/spf/outboundGuard.ts` | node:http `write()` buffers chunks until `end()`, scans the full body, then flushes; bounded at max(4x scan limit, 1 MB) and fails closed beyond that. | Closes split-chunk bypass; limits memory abuse. |
| `src/agent/spf/outboundGuard.ts` | Non-bulk bodies longer than scan window (`exceeds_scan_limit`) are refused instead of partially scanned. | Closes post-window exfiltration; may refuse legitimate large non-base64 bodies (documented tradeoff). |
| `src/agent/spf/outboundGuard.ts` | Fetch wrapper fail-closes on screening errors, unreadable Request bodies, and stops retrying after network failure; node:http fails closed on non-URL screening errors. | Removes fail-open retry/error paths. |
| `lpvCore.ts` | Challenges record the stop generation and fail closed after stop + recovery. | Prevents stale approvals surviving an emergency stop. |
| `scripts/lib/spfLiveServer.ts` | Isolation env vars apply after overrides; failed taskkill falls back to child.kill. | Test isolation cannot be overridden; cleaner stop. |
| `browserCdp.ts` | `browserStop()` kills the full process tree on Windows, rejects pending CDP calls, clears event waiters, waits for port close, kills any lingering listener PID on the dedicated CDP port, and guards `exit`/`ws.close` so an old browser cannot clobber a new one. | Restores deterministic post-restart fill refusal; prevents cross-session tab reuse. |
| `serverSafety.ts` | `activateStop()` and `armStop()` call `serverPermissions.revokeAllTemporary()` and record the revoked count in audit. | Stop invalidates outstanding temporary capabilities, including vault retrieval. |
| `lpvCore.ts` | Fill grants record the E5 stop generation; `fillEntry` rejects grants from an earlier stop generation. `approveChallenge` fill re-checks stop/unlock/writable state inside the serialized fill queue. | Closes post-stop grant reuse and queued-fill stop race. |
| `scripts/lib/spfLiveServer.ts` | New isolated live-server harness: temp `KRISHA_SANDBOX_DIR`/`KRISHA_FS_ROOTS`, unique port, empty model key, port-free check, health polling, Windows process-tree kill, temp cleanup. | Enables safe live testing without touching the real store. |
| `scripts/test-spf-security-acceptance.ts` | New SPF acceptance suite. | Measurable SPF pass/fail criteria. |
| `scripts/test-lpv-security-acceptance.ts` | New LPV acceptance suite. | Measurable LPV pass/fail criteria. |

No changes were made to the production data in the real E5/LPV store. All test stores are temporary directories in `os.tmpdir()`.

---

## 3. Acceptance criteria and results

### 3.1 SPF acceptance suite

Command: `npx tsx scripts/test-spf-security-acceptance.ts`

Measurable criteria: every section assertion must pass; any fail increments `failed` and exits 1.

| Area | What was tested | Result |
|---|---|---|
| A. Detection and policy [SIMULATED] | Password/OTP/card redaction, benign allow, skip/override flags ignored, base64 and URI-encoded secret blocking, image metadata block/allow, throwing detector and slow detector fail-closed, JSON allowed/redacted, JSON depth/budget/oversized-string fail-closed BLOCK. | 21/21 pass |
| B. SPF audit [SIMULATED] | Audit records REDACT destination/decision; no secret in audit dump. | 4/4 pass |
| C. Outbound guard [LOCAL LOOPBACK RECEIVER] | Clean fetch intact; init.body redacted on wire; Request-object body redacted or blocked; consumed Request body fails closed; post-screening network failure is not retried with raw body; base64 blocked; custom header blocked; non-bulk >scan-window blocked; nested JSON secret blocked or redacted; node:http multi-chunk benign intact; split-chunk secret blocked; non-bulk node body blocked; >1 MB buffer cap blocked; wire log contains no secret. | 25/25 pass |
| D. SPF+LPV integration and live server [ISOLATED PROCESS] | LPV entry secret redacted from prompt; LPV audit no secret; LPV chain verifies; live vision/chat/research/TTS SPF blocks; emergency stop returns HTTP 423 for SPF-gated vision and LPV entry; fresh process verifies durable E5 audit chain; audit contains `spf_decision`, `e5_stop_blocked`, and no secret. | 17/17 pass |

Total: **67 passed, 0 failed**, exit 0.

### 3.2 LPV acceptance suite

Command: `npx tsx scripts/test-lpv-security-acceptance.ts`

Measurable criteria: every assertion must pass; any fail increments `failed` and exits 1.

| Area | What was tested | Result |
|---|---|---|
| A. Isolation/lifecycle [ISOLATED + REAL DPAPI] | Fresh state, full protection, isolated root outside model roots, protected path refusals, locked write/grant/restore refusals, double-init refusal, unlock, current Windows SID binding. | 17/17 pass |
| B. Encryption/privacy [ISOLATED + REAL DPAPI] | No plaintext password/username/notes in vault/key/account/audit; unique IVs; identical passwords yield different ciphertext; wrapped DPAPI blob; lock zeroes key material; locked listing unverified; backup creation; generation increment; backup has no plaintext. | 17/17 pass |
| C. Access control [SIMULATED] | Category A policy-auto refusal; temporary-secret label refusal; save challenge token required/forged refused/draft-bound/single-use/replay refused; concurrent approval exactly one succeeds; stop blocks challenge approval/mutation/grant; recovery; pre-stop pending fill and approved save challenges invalid after stop+recovery; decline; server once permission consumed once; expired grant refused; stop revokes temporary server grant; pre-stop grant invalid after stop+recovery. | 23/23 pass |
| D. Concurrency/reliability [SIMULATED] | Concurrent unlock serialized; auto-lock and key zeroing; core stop rejection; audit history verified/readable. | 7/7 pass |
| E. Corruption/recovery/restart [CHILD PROCESSES] | Fresh process restart; tampered primary fails unlock, enters TAMPERED, backup restore recovers; corrupted backup refuses restore and stays TAMPERED; unparseable vault boots TAMPERED and restores; account SID mismatch refuses unlock, correct binding recovers; incomplete store boots TAMPERED; audit-chain record tamper detected and restored audit verifies. | 15/15 pass |
| F. Live server route enforcement [LOCAL ISOLATED PROCESS] | Vault status ungated metadata; init/unlock; temporary-secret label refused; operator-direct save; response/listing no secret; fill route 403 without `vault.retrieve`; fill request issues grant metadata; stop blocks vault entry/unlock/fill with 423; status remains 200; live LPV audit records events with no secret. | 17/17 pass |

Total: **102 passed, 0 failed**, exit 0.

### 3.3 Regression and integration suites run

| Suite | Result | Exit | Notes |
|---|---|---|---|
| `npx tsc --noEmit` | exit 0 | 0 | No type errors. |
| `scripts/test-spf.ts` | 220 passed, 0 failed | 0 | Live section now runs via recreated helper. |
| `scripts/test-spf-visual.ts` | 110 passed, 3 failed | 1 | Known pre-existing failures in server OCR redaction path (DIRECT UPLOAD got block). Fail-closed. Not modified. |
| `scripts/test-lpv-core.ts` | 92 passed, 0 failed | 0 | Lifecycle, crypto, tamper, policy, audit, restart, degraded. |
| `scripts/test-lpv-security.ts` | 55 passed, 0 failed | 0 | Was 54/1 before `browserStop()` fix; includes real local CDP browser restart fill refusal. |
| `scripts/test-exec-gate.ts` | 41 passed, 0 failed | 0 | Execution gate unchanged. |
| `scripts/test-security-intel.ts` | 110 passed, 0 failed | 0 | Security intelligence unchanged. |
| `scripts/test-security-persistence-acceptance.ts` | 65 passed, 0 failed | 0 | E5 persistence, revocation, restart. |
| `scripts/test-safety-phase18.ts` | 62 passed, 0 failed | 0 | SafetyGate/tool boundaries. |
| `scripts/test-e5-m1.ts` | 87 passed, 0 failed | 0 | Emergency stop/permissions/protected store. |
| `scripts/test-containment.ts` | 142 passed, 0 failed | 0 | Containment and approval authority. |

---

## 4. Simulated vs real-machine verification

| Category | What ran | Classification |
|---|---|---|
| Synthetic detection/policy tests | Fake secrets, injected detectors, unit firewall calls | **SIMULATED** |
| Local HTTP receiver tests | Real node:http loopback server on 127.0.0.1, No external network | **LOCAL LOOPBACK** (real sockets, synthetic destination) |
| Isolated live server tests | Spawned real `server.ts` process with temp store and empty model key | **REAL PROCESS / ISOLATED STORE** |
| Child-process restart/tamper tests | Fresh node/tsx processes reading/writing temp LPV stores | **REAL PROCESS / SIMULATED CORRUPTION** |
| Windows DPAPI/SID tests | Real DPAPI protect/unprotect and current SID comparison on temp stores | **REAL-MACHINE (DPAPI)** |
| Browser restore/restart fill test (`test-lpv-security.ts`) | Real headless Chrome/Edge CDP on Windows against loopback page, synthetic credentials | **REAL-MACHINE BROWSER**, synthetic page/secrets |
| Visual OCR tests (`test-spf-visual.ts`) | Real Windows OCR worker for unit sections; live server endpoint OCR path failing | **REAL-MACHINE OCR**, endpoint path **FAILED/UNVERIFIED** |
| Real external API/DNS egress | Not performed; no real keys or external endpoints used | **UNVERIFIED** |
| Real production store / live port 3000 server | Not touched, not restarted, not tampered | **UNVERIFIED / OUT OF SCOPE BY DESIGN** |
| Different Windows user logon / other-account DPAPI | SID mismatch simulated by editing `account.json`; actual second-user logon not tested | **SIMULATED MISMATCH** |
| NTFS disk forensics / deleted-cluster recovery | Not measured | **UNVERIFIED** |

---

## 5. Remaining risks and limitations

1. **Same-user OS trust boundary** — Krisha runs under the user's Windows account. Another process running as the same user can call loopback HTTP APIs, DPAPI, the recovery pipe, or inspect process memory. The vault is protected against other OS accounts and offline file access, not against a malicious same-user process. Loopback HTTP has no separate operator authentication; baseline server permissions grant `vault.manage` to the local UI. Approval tokens are delivered through the same local operator surface.
2. **SPF detection is pattern/format based** — Novel secret formats, encrypted or multi-layer encoded content, steganography, or data split below detection thresholds can evade SPF. OCR/visual inspection improves coverage but is best-effort and can fail open only by explicit allow of unreadable non-sensitive-looking content; OCR failures themselves block transfer.
3. **Visual OCR server endpoint regression** — `test-spf-visual.ts` shows 3 failures in the live `/api/vision/analyze` OCR redaction path: the endpoint blocks instead of accepting a redacted image. This is fail-closed for privacy but breaks that feature path. Prior report attributes it to user-owned WIP. It remains **not fixed** in this work.
4. **Outbound guard scope** — The guard patches Node `fetch`, `http`, and `https` `ClientRequest`. It does not intercept raw TCP/UDP/TLS sockets, DNS queries, WebSocket frames, native addons, child processes, browsers' own network stack, or other runtimes. Bulk base64 bodies (>85% base64 and >64 KB) are intentionally skipped by the transport guard and rely on endpoint gates (for example the vision gate). Non-bulk bodies above the scan window are now refused fail-closed, which may reject legitimate large payloads. Fetch `init.body` values that are `FormData`, `Blob`, or `ReadableStream` are not screened (pre-existing; no current server caller uses them). Calling `flushHeaders()` before `end()` can release URL/headers before body screening finishes.
5. **Emergency stop recovery and temporary grants** — Activation/arming now revokes temporary server grants and LPV grants are stop-generation-bound. A stop activated through HTTP without a credential still requires out-of-band recovery (stop server, remove `stop-state.json`, restart), by design. Vault key material remains resident in memory while the vault is UNLOCKED even if an emergency stop is activated elsewhere; operations are refused at the gate, and explicit lock or auto-lock clears keys.
6. **Explicit lock during an in-flight fill** — Auto-lock defers while fills are in flight (`fillsInFlight`), but an explicit manual `lockVault()` can zero keys while a fill is already awaiting CDP. Already-dispatched in-page typing cannot be recalled; the fill then fails or completes with already-decrypted local values and records its outcome. This race is a residual limitation, not tested under real browser timing.
7. **LPV backup retention** — `vault.json.bak` intentionally holds the previous generation and can retain ciphertext of a deleted or updated entry until the next write or until restore. Backup restore is MAC-verified and account-bound, and ciphertext contains no plaintext, but disk-level deletion of backup history is not guaranteed. NTFS freed-cluster retention is also not addressed. This behavior is documented by existing tests.
8. **Audit-chain local-writer limitation** — SPF/LPV/E5 audit chains detect modification, truncation, reordering, and torn lines within the stored file. Segment restart records are accepted as honest evidence of prior loss, so a local writer who can replace or delete the entire audit file can still forge or erase history; there is no external WORM/remote anchor. SPF in-memory audit ring is bounded (300 events). E5 synchronous audit failures set `auditDegraded` rather than crashing safety gates; LPV audit append failures throw after some operations may already be persisted.
9. **Browser/CDP control boundary** — The headless browser is controlled over local CDP on port 9223 with no authentication. Same-user processes can attach to that port. Browser profile data remains in a temp directory; cleanup of that profile directory is not enforced by `browserStop()`. Fill origin pinning and atomic in-page origin verification reduce cross-origin risk but do not protect against a compromised local browser process or page DOM after typing.
10. **Approval-surface limitations** — Pending challenges and decision tokens are available through the local operator API. Any local process that can reach the loopback server and satisfy server permissions can read/approve pending challenges. Server-side authentication between UI and same-user processes is outside the existing architecture.
11. **Non-Windows behavior** — POSIX seal fallback exists in `lpvDpapi.ts`, but this assessment was executed only on Windows. POSIX fallback security properties and filesystem protections are **UNVERIFIED** on Linux/macOS.
12. **Production deployment state** — The live production server on the user's machine was not restarted or tested with these changes. Only isolated temp stores and loopback test servers were exercised. Production rollout and verification with the real store remain to be done by the operator.
13. **SPF JSON direct API object keys** — `inspectJsonPayload` scans string values but not property names. No production caller was found (only tests and the performance benchmark); server text/JSON paths use `inspectText`/`inspectTextFields`, which scan the serialized text including keys.

---

## 6. Explicitly UNVERIFIED areas

- Real outbound model/API/DNS traffic with real credentials and real network egress policy.
- Real production E5/LPV store migration, existing user vault data, and backup/restore on the real store.
- Real second Windows user logon and cross-account DPAPI access attempt.
- Real browser signed into a live third-party website with a real stored account (tests use synthetic local pages).
- Real visual OCR redaction through `/api/vision/analyze` (3 known failing assertions).
- Disk-level secure deletion and forensic recovery on NTFS.
- WebSocket, raw socket, DNS, native-module, and non-Node egress interception.
- Non-Windows (POSIX) LPV protection and browser behavior.
- Long-duration concurrency/soak behavior, clock changes, and OS-level tampering by an administrator or same-user attacker.
- Real emergency-stop recovery on the production server (only isolated stores were tested).

---

## 7. Run commands

```bash
npx tsc --noEmit
npx tsx scripts/test-spf-security-acceptance.ts
npx tsx scripts/test-lpv-security-acceptance.ts
npx tsx scripts/test-spf.ts
npx tsx scripts/test-spf-visual.ts
npx tsx scripts/test-lpv-core.ts
npx tsx scripts/test-lpv-security.ts
npx tsx scripts/test-security-persistence-acceptance.ts
```

All tests use synthetic secrets and isolated temp stores. They do not send external messages or modify the production vault.
