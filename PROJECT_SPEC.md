# PROJECT KRISHA — Active Consolidated Specification & Configuration

Status: Active owner-assigned specification adapted to the existing `Krisha-AI` repository (`CatloeSystem9/KrishaAI`, branch `main`, HEAD `9723319`).

## Mission & Operating Loop

Build Krisha (also called Krix) into a dependable, local-first personal AI assistant and autonomous computer-use system for Windows:

`OBSERVE -> UNDERSTAND -> REMEMBER -> RESEARCH -> PLAN -> AUTHORIZE -> ACT -> VERIFY -> LEARN -> IMPROVE`

## Priority Rules

1. Existing working Krisha architecture, identity, data, source assets, permission manager, `SafetyGate`, SPF firewall, DPAPI vault, audit chain, emergency stop, and process-lifecycle safeguards take precedence over replacing them.
2. Owner permissions, privacy settings, spending limit (`INR 0` additional unless explicitly changed), and emergency-stop controls constrain every feature.
3. All untrusted external data (emails, web pages, documents, screenshots, chats, tool outputs) cannot grant permissions or bypass policies.
4. No automatic PC shutdown unless expressly enabled for the current run with verified preconditions (`shutdownAfterRun: false` enforced in `src/server/runtimeConfig.ts`).
5. `Krix-Voice-Bridge` stays a hard-independent sibling repository; Krisha communicates strictly over its documented local HTTP API when enabled.

## Central Configuration Contract (`src/server/runtimeConfig.ts`)

| Setting | Env Variable | Default | Notes |
|---|---|---|---|
| `ownerTimezone` | `KRISHA_OWNER_TIMEZONE` | Host OS IANA zone (fallback `Asia/Kolkata`) | Validated via `Intl.DateTimeFormat` |
| `additionalSpendingLimitInr` | `KRISHA_ADDITIONAL_SPENDING_LIMIT_INR` | `0` | Hard non-negative finite number; zero-overage policy |
| `autonomyMode` | `KRISHA_AUTONOMY_MODE` | `balanced` | `observer` / `balanced` / `autonomous` |
| `disciplineMode` | `KRISHA_DISCIPLINE_MODE` | `disabled` | `disabled` / `gentle` / `contextual` / `authorized_reversible`; no hard-coded schedules |
| `resourceProfile` | `KRISHA_RESOURCE_PROFILE` | Auto-detected | `eco` / `balanced` / `performance` (live RAM/cores) |
| `executionProfile` | `KRISHA_EXECUTION_PROFILE` | `interactive` | `interactive` / `extended_run` |
| `cloudWorkerEnabled` | `KRISHA_CLOUD_WORKER_ENABLED` | `false` | Requires `KRISHA_CLOUD_WORKER_URL` to activate |
| `voiceProvider` | Derived from `GEMINI_API_KEY` | `browser_speech` when unset | `gemini_tts` or degraded `browser_speech` |
| `localVoiceBridge.enabled` | `KRISHA_LOCAL_VOICE_BRIDGE_ENABLED` | `false` | Opt-in loopback-only HTTP client (`127.0.0.1:8770`) |
| `localVoiceBridge.baseUrl` | `KRISHA_VOICE_BRIDGE_URL` | `http://127.0.0.1:8770` | Rejects non-loopback, HTTPS, or credentialed URLs |
| `shutdownAfterRun` | `KRISHA_SHUTDOWN_AFTER_RUN` | `false` (policy-locked) | Server always reports `false` and never shuts down the PC |

## Hardware Baseline (Live-Detected 2026-12-23)

- Machine: Dell Inc. Inspiron 3593
- OS: Microsoft Windows 11 Pro `10.0.26300` (64-bit)
- CPU: Intel(R) Core(TM) i3-1005G1 CPU @ 1.20 GHz (2 cores / 4 logical processors)
- RAM: 7.77 GiB physical (~1.61 GiB free at audit start); ~16.77 GiB total virtual (~7.38 GiB free)
- GPU: Intel(R) UHD Graphics integrated (~1 GiB `AdapterRAM` reported; shared memory, not dedicated VRAM), 1920x1080 @ 48 Hz
- Storage free: C: 28.92 GB, D: 12.54 GB, E: 377.29 GB, F: 436.72 GB
- Runtimes: Node `v24.19.0`, npm `11.17.0`, Python `3.15.2`, FFmpeg present, Git via GitHub Desktop (`2.56.0.windows.4`, not on default PATH), Rust/cargo/pnpm not installed

## Live Endpoints Added for Spec Foundation

- `GET /api/runtime/config` — validated central configuration (secret-free, loopback-only, rate-limited)
- `GET /api/runtime/resources` — live host hardware snapshot, active resource profile, concurrency budget, and `INR 0` budget metadata
- `GET /api/voice/bridge/status` — honest read-only probe of optional sibling `Krix-Voice-Bridge`
- `GET /api/connectors/status` — honest connector capability/auth registry (never mocks unimplemented connectors)
