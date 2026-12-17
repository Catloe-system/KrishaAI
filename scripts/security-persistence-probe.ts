/**
 * Restart probe for the security-persistence acceptance suite.
 *
 * Runs in a fresh process against the SAME protected store, so it proves
 * what survives a server restart: emergency-stop state, audit chain
 * verifiability, and persisted session revocations. Read-only — it never
 * recovers a stop or changes any authority.
 */
import { serverPermissions, stopKind, stopSnapshot, verifyAuditChain } from '../serverSafety';

const out = {
  stopKind: stopKind(),
  generation: stopSnapshot().generation,
  storageProtection: stopSnapshot().storageProtection,
  audit: verifyAuditChain(),
  revoked: ['screen.observation', 'mouse.control', 'keyboard.control'].filter((p) =>
    serverPermissions.isExplicitlyRevoked(p)
  ),
  screenGranted: serverPermissions.isGranted('screen.observation'),
};
console.log(JSON.stringify(out));
process.exit(0);
