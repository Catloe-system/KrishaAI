# Integrations & Connector Matrix

Truthful status as of 2026-12-23. Live programmatic view is served by `GET /api/connectors/status` (loopback-only, secret-free). Presence of an API key in `.env` is reported as `configured`, not live-verified.

| Connector | Status | Implemented | Auth / Config | Cost Model | Notes |
|---|---|---|---|---|---|
| Google Gemini API | `configured` (key present in `.env`, len=53; live quota not probed) | Yes | `GEMINI_API_KEY` | `api_key_required` (verify free tier under `INR 0`) | Chat waterfall, memory extract, TTS, transcribe, SPF-gated vision. |
| Google Maps Geocoding / Grounding | `configured` (key present in `.env`, len=39; live quota not probed) | Yes | `GOOGLE_MAPS_API_KEY` | `api_key_required` | Falls back to OpenStreetMap Nominatim when unavailable. |
| Krix Voice Bridge (sibling repo) | `disabled` by default (port `8770` unreachable at audit time) | Yes (`src/server/voiceBridgeClient.ts`) | `KRISHA_LOCAL_VOICE_BRIDGE_ENABLED=true`, loopback `http://127.0.0.1:8770` | `free_local` | Hard-independent sibling repo; `/health`, `/voices`, `/convert` verified via local stub. |
| Ollama Local Model | `disabled` | Yes (`server.ts` optional path) | `KRISHA_LOCAL_MODEL` / `OLLAMA_HOST` | `free_local` | 5 s timeout; never assumed running. Monitor RAM headroom on 8 GB class device. |
| Local Filesystem | `available_local` | Yes (`systemAgentServer.ts`, `serverSafety.ts`) | `KRISHA_FS_ROOTS` + `PermissionManager` | `free_local` | Write default-deny; E5 protected store & system dirs blocked. |
| Krisha-Owned Browser (CDP) | `available_local` | Yes (`browserCdp.ts`) | Chrome/Edge installed | `free_local` | Isolated profile; owner browser profile never touched. |
| GitHub | `not_implemented` | No | Requires OAuth/PAT + write-approval policy | `oauth_required` | Local git inspection only (Git found via GitHub Desktop). |
| Gmail | `not_implemented` | No | Requires Google OAuth | `oauth_required` | Sending will require explicit owner approval. |
| Google Calendar | `not_implemented` | No | Requires Google OAuth | `oauth_required` | Local browser calendar exists in `habitStorage.ts`; cloud sync absent. |
| Google Drive | `not_implemented` | No | Requires Google OAuth | `oauth_required` | No mock data substituted. |
| Google Sheets | `not_implemented` | No | Requires Google OAuth | `oauth_required` | Local `.xlsx` create/read/edit works offline via ExcelJS (`officeCore.ts`). |
| YouTube / YouTube Studio | `not_implemented` | No | Optional creator workflow + OAuth | `oauth_required` | Public edits/publishing require owner approval. |
| vidIQ | `not_implemented` | No | API/MCP entitlement unverified | `unknown_verify_quota` | Disabled under `INR 0` spending limit. |
| Independent Cloud Worker | `disabled` | No | Separate host + `KRISHA_CLOUD_WORKER_URL` | `free_tier_gated` | No desktop-off remote worker deployed. |
