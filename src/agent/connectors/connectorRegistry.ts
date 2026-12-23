/**
 * Extensible connector status registry.
 *
 * Truthful capability reporting only: a connector is NEVER labelled connected
 * from a mock response or an empty API key field. External OAuth connectors
 * without real implementation/auth remain honestly marked `not_implemented` or
 * `unauthenticated`, and zero credential values ever enter this structure.
 */

export type ConnectorStatus =
  | 'configured'
  | 'available_local'
  | 'unauthenticated'
  | 'unavailable'
  | 'disabled'
  | 'not_implemented';

export type ConnectorCostModel =
  | 'free_local'
  | 'free_tier_gated'
  | 'api_key_required'
  | 'oauth_required'
  | 'unknown_verify_quota';

export interface ConnectorDescriptor {
  id: string;
  label: string;
  status: ConnectorStatus;
  implemented: boolean;
  authenticated: boolean;
  verifiedRead: boolean;
  verifiedWrite: boolean;
  scopes: string[];
  costModel: ConnectorCostModel;
  rateLimitNote: string;
  lastSyncAt: number | null;
  error?: string;
  recoveryHint: string;
}

export interface ConnectorStatusInputs {
  geminiConfigured: boolean;
  googleMapsConfigured: boolean;
  ollamaConfigured: boolean;
  localVoiceBridgeEnabled: boolean;
  localVoiceBridgeReachable?: boolean | null;
  localVoiceBridgeError?: string;
  browserAutomationAvailable?: boolean;
  additionalSpendingLimitInr: number;
  cloudWorkerEnabled: boolean;
}

export interface ConnectorStatusSnapshot {
  sampledAt: number;
  additionalSpendingLimitInr: number;
  connectors: ConnectorDescriptor[];
}

export function buildConnectorStatusSnapshot(inputs: ConnectorStatusInputs): ConnectorStatusSnapshot {
  const bridgeStatus: ConnectorStatus = !inputs.localVoiceBridgeEnabled
    ? 'disabled'
    : inputs.localVoiceBridgeReachable === true
      ? 'available_local'
      : 'unavailable';

  const connectors: ConnectorDescriptor[] = [
    {
      id: 'gemini_ai',
      label: 'Google Gemini API',
      status: inputs.geminiConfigured ? 'configured' : 'unauthenticated',
      implemented: true,
      authenticated: inputs.geminiConfigured,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: ['chat', 'memory_extract', 'tts', 'transcribe', 'vision_spf_gated'],
      costModel: 'api_key_required',
      rateLimitNote: 'Model waterfall with per-model cooldowns on 429/quota; verify free-tier quota before use.',
      lastSyncAt: null,
      recoveryHint: inputs.geminiConfigured
        ? 'API key is present in environment (not verified live by this status check).'
        : 'Set GEMINI_API_KEY in .env to enable Gemini; local fallback remains active.',
    },
    {
      id: 'google_maps',
      label: 'Google Maps Geocoding / Grounding',
      status: inputs.googleMapsConfigured ? 'configured' : 'unauthenticated',
      implemented: true,
      authenticated: inputs.googleMapsConfigured,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: ['geocode', 'grounding'],
      costModel: 'api_key_required',
      rateLimitNote: 'Falls back to OpenStreetMap Nominatim when unavailable.',
      lastSyncAt: null,
      recoveryHint: inputs.googleMapsConfigured
        ? 'GOOGLE_MAPS_API_KEY present in environment (live call not performed by this check).'
        : 'Set GOOGLE_MAPS_API_KEY in .env; Nominatim fallback handles basic geocoding.',
    },
    {
      id: 'krix_voice_bridge',
      label: 'Krix Voice Bridge (local HTTP)',
      status: bridgeStatus,
      implemented: true,
      authenticated: false,
      verifiedRead: inputs.localVoiceBridgeReachable === true,
      verifiedWrite: false,
      scopes: ['local_http_health', 'local_http_voices', 'local_http_convert'],
      costModel: 'free_local',
      rateLimitNote: 'Loopback-only (127.0.0.1); hard-independent sibling service.',
      lastSyncAt: inputs.localVoiceBridgeReachable ? Date.now() : null,
      ...(inputs.localVoiceBridgeError ? { error: inputs.localVoiceBridgeError } : {}),
      recoveryHint: !inputs.localVoiceBridgeEnabled
        ? 'Disabled by default. Start sibling Krix-Voice-Bridge and set KRISHA_LOCAL_VOICE_BRIDGE_ENABLED=true.'
        : inputs.localVoiceBridgeReachable
          ? 'Reachable on loopback.'
          : 'Start Krix-Voice-Bridge locally on its configured loopback port; original TTS audio fallback stays active.',
    },
    {
      id: 'ollama_local',
      label: 'Ollama Local Model',
      status: inputs.ollamaConfigured ? 'configured' : 'disabled',
      implemented: true,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: ['local_chat_short'],
      costModel: 'free_local',
      rateLimitNote: '5 s abort timeout; never assumed present without running daemon.',
      lastSyncAt: null,
      recoveryHint: inputs.ollamaConfigured
        ? 'Configured; ensure local Ollama daemon is running and fits available RAM.'
        : 'Optional. Set KRISHA_LOCAL_MODEL / OLLAMA_HOST only if RAM headroom supports a small quantized model.',
    },
    {
      id: 'local_filesystem',
      label: 'Local Filesystem (Scoped Roots)',
      status: 'available_local',
      implemented: true,
      authenticated: true,
      verifiedRead: true,
      verifiedWrite: true,
      scopes: ['filesystem.read', 'filesystem.write (default-deny)'],
      costModel: 'free_local',
      rateLimitNote: 'Bounded to KRISHA_FS_ROOTS; E5 protected storage and system directories blocked.',
      lastSyncAt: null,
      recoveryHint: 'Write operations remain gated by PermissionManager and SafetyGate.',
    },
    {
      id: 'local_browser_cdp',
      label: 'Krisha-Owned Browser Automation (CDP)',
      status: inputs.browserAutomationAvailable === false ? 'unavailable' : 'available_local',
      implemented: true,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: ['browser.interaction'],
      costModel: 'free_local',
      rateLimitNote: 'Rate-limited to 30 actions/min; uses isolated Krisha-owned browser profile.',
      lastSyncAt: null,
      recoveryHint: 'Requires Chrome or Edge installed; owner browser profile is never touched.',
    },
    {
      id: 'github',
      label: 'GitHub',
      status: 'not_implemented',
      implemented: false,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: [],
      costModel: 'oauth_required',
      rateLimitNote: 'No authenticated GitHub connector wired yet; local git metadata inspection only.',
      lastSyncAt: null,
      recoveryHint: 'Requires owner-scoped token/OAuth setup and explicit write approval policy before enabling.',
    },
    {
      id: 'gmail',
      label: 'Gmail',
      status: 'not_implemented',
      implemented: false,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: [],
      costModel: 'oauth_required',
      rateLimitNote: 'Sending will require explicit approval once implemented.',
      lastSyncAt: null,
      recoveryHint: 'Requires Google OAuth consent and owner approval; no mock data substituted.',
    },
    {
      id: 'google_calendar',
      label: 'Google Calendar',
      status: 'not_implemented',
      implemented: false,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: [],
      costModel: 'oauth_required',
      rateLimitNote: 'Local calendar events exist in browser storage; Google Calendar sync not implemented.',
      lastSyncAt: null,
      recoveryHint: 'Requires Google OAuth consent before cloud calendar sync can be enabled.',
    },
    {
      id: 'google_drive',
      label: 'Google Drive',
      status: 'not_implemented',
      implemented: false,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: [],
      costModel: 'oauth_required',
      rateLimitNote: 'Not connected.',
      lastSyncAt: null,
      recoveryHint: 'Requires Google OAuth consent and explicit folder scope.',
    },
    {
      id: 'google_sheets',
      label: 'Google Sheets',
      status: 'not_implemented',
      implemented: false,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: [],
      costModel: 'oauth_required',
      rateLimitNote: 'Local .xlsx creation/read/edit works offline via ExcelJS; cloud Sheets not implemented.',
      lastSyncAt: null,
      recoveryHint: 'Use local ExcelJS spreadsheet tools offline, or configure Google OAuth when implemented.',
    },
    {
      id: 'youtube_studio',
      label: 'YouTube / YouTube Studio (Optional)',
      status: 'not_implemented',
      implemented: false,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: [],
      costModel: 'oauth_required',
      rateLimitNote: 'Optional creator workflow; public edits/publishing require owner approval.',
      lastSyncAt: null,
      recoveryHint: 'Enable only when owner configures a creator workflow and OAuth scopes.',
    },
    {
      id: 'vidiq',
      label: 'vidIQ (Optional)',
      status: 'not_implemented',
      implemented: false,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: [],
      costModel: 'unknown_verify_quota',
      rateLimitNote: 'Verify API/MCP access and per-call cost against INR 0 spending limit before connecting.',
      lastSyncAt: null,
      recoveryHint: 'A paid subscription does not imply API entitlement; remains disabled under INR 0 policy.',
    },
    {
      id: 'cloud_worker',
      label: 'Independent Cloud Worker',
      status: inputs.cloudWorkerEnabled ? 'configured' : 'disabled',
      implemented: false,
      authenticated: false,
      verifiedRead: false,
      verifiedWrite: false,
      scopes: [],
      costModel: 'free_tier_gated',
      rateLimitNote: 'Desktop-off jobs require a genuinely separate authenticated remote host.',
      lastSyncAt: null,
      recoveryHint: 'Disabled until an authorized zero-cost remote worker host is configured and deployed.',
    },
  ];

  return {
    sampledAt: Date.now(),
    additionalSpendingLimitInr: inputs.additionalSpendingLimitInr,
    connectors,
  };
}
