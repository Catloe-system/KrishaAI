/**
 * Vuln-research pipeline (three-track work, track 2).
 *
 * A native port of Decepticon's five-stage pipeline, scaled to Krisha:
 *   Scanner  — walks recorded findings, emits CANDIDATEs via version
 *              signatures + banner heuristics
 *   Detector — promotes candidates with >= 2 independent evidence channels
 *              to VULNERABLE + hypothesis
 *   Verifier — CONFIRMED only when a SECOND, different-channel evidence
 *              exists (banner + behavior, never two copies of the same)
 *   Exploiter — delegates to the orchestrator's expansion hook (exploit
 *              objectives are INJECTED, never assumed)
 *   Patcher  — deferred to the Vaccine checklist (Scribe) in v1
 *
 * State flows through the findings store (finding.pipeline), never through
 * model memory. The signature map covers lab classics so tests are
 * deterministic without any network.
 */

import type { Finding, FindingPipeline } from '../types';
import { rtId } from '../types';

// ---------------------------------------------------------------------------
// Signature map — deterministic scanner knowledge (lab classics)
// ---------------------------------------------------------------------------

export interface VulnSignature {
  name: string;
  cve?: string;
  /** Matches service/banner text (label + detail, lowercased). */
  match: RegExp;
  severity: 'critical' | 'high' | 'medium';
  /** The second evidence channel the verifier demands before CONFIRMED. */
  verifyChannel: 'port-open' | 'banner-exact' | 'version-range';
}

export const KNOWN_SIGNATURES: VulnSignature[] = [
  { name: 'vsftpd 2.3.4 backdoor', cve: 'CVE-2011-2099', match: /vsftpd 2\.3\.4/, severity: 'critical', verifyChannel: 'port-open' },
  { name: 'UnrealIRCd backdoor', match: /unreal3?ircd.*(3\.2\.2\.1|backdoor)/, severity: 'critical', verifyChannel: 'port-open' },
  { name: 'distccd unauthenticated RCE', match: /distccd v1\s*\(three/i, severity: 'critical', verifyChannel: 'port-open' },
  { name: 'Samba 3.x command execution', cve: 'CVE-2007-2447', match: /samba 3\.0\.2[0-9]/, severity: 'high', verifyChannel: 'port-open' },
  { name: 'vsftpd pre-3.0.3 (legacy)', match: /vsftpd (1\.[0-9]|2\.[0-2])/, severity: 'medium', verifyChannel: 'port-open' },
  { name: 'Apache 2.2 (legacy, EOL)', match: /apache 2\.2\./, severity: 'medium', verifyChannel: 'version-range' },
  // Offense feature batch: wider lab-classic coverage (services commonly
  // found on intentionally-vulnerable ranges). A match is only a CANDIDATE —
  // the detector still demands two channels and the verifier reachability.
  { name: 'ProFTPD 1.3.1 mod_backdoor', cve: 'CVE-2010-3903', match: /proftpd[- ]?1\.3\.1\b/, severity: 'critical', verifyChannel: 'port-open' },
  { name: 'Java RMI registry exposed (unauthenticated)', match: /java rmi|rmi registry|rmiregistry/, severity: 'high', verifyChannel: 'port-open' },
  { name: 'Apache Tomcat examples/manager application exposed', match: /tomcat.{0,40}\b(examples|manager|host-manager)\b/, severity: 'medium', verifyChannel: 'version-range' },
  { name: 'PHP 5.x (end-of-life)', match: /php[\/ ]5\.[0-4]\.\d/, severity: 'medium', verifyChannel: 'banner-exact' },
  { name: 'OpenSSH 4.x (end-of-life)', match: /openssh[ _-]?4\.\d/, severity: 'medium', verifyChannel: 'version-range' },
  { name: 'MySQL 5.0.x (end-of-life)', match: /mysql.{0,16}\b5\.0\.\d/, severity: 'medium', verifyChannel: 'version-range' },
  { name: 'VNC 4.1.1 (weak authentication)', match: /vnc.{0,12}4\.1\.1|realvnc 4\.1/, severity: 'high', verifyChannel: 'port-open' },
  { name: 'rlogin/rsh (r-services) exposed', match: /\b(?:rlogin|rsh|rexec)\b/, severity: 'medium', verifyChannel: 'port-open' },
  { name: 'telnetd (cleartext remote login)', match: /\btelnetd?\b/, severity: 'medium', verifyChannel: 'port-open' },
];

// ---------------------------------------------------------------------------
// Stage 1 — Scanner
// ---------------------------------------------------------------------------

export interface Candidate {
  id: string;
  signature: string;
  cve?: string;
  severity: VulnSignature['severity'];
  /** The host/port the candidate is about. */
  target: string;
  /** Heuristic score 0..1 (signature exactness x service confidence). */
  score: number;
  /** Evidence channel #1: the recorded finding that produced the candidate. */
  fromFindingId: string;
}

export function scanFindings(findings: Finding[]): Candidate[] {
  const candidates: Candidate[] = [];
  for (const f of findings) {
    if (f.kind !== 'service' && f.kind !== 'host') continue;
    const haystack = `${f.label} ${f.detail}`.toLowerCase();
    const target = f.target ?? f.label.match(/(\d+\.\d+\.\d+\.\d+)/)?.[1] ?? 'unknown';
    for (const sig of KNOWN_SIGNATURES) {
      if (sig.match.test(haystack)) {
        candidates.push({
          id: rtId('cand'),
          signature: sig.name,
          cve: sig.cve,
          severity: sig.severity,
          target,
          score: sig.severity === 'critical' ? 0.9 : sig.severity === 'high' ? 0.7 : 0.5,
          fromFindingId: f.id,
        });
      }
    }
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Stage 2 — Detector (>= 2 independent evidence channels to promote)
// ---------------------------------------------------------------------------

export interface Promotion {
  candidate: Candidate;
  hypothesis: string;
  channels: string[];
}

/**
 * Channel counting: which independent kinds of evidence exist for this
 * candidate's target? A version banner and a service/port finding are two
 * channels; two copies of the same banner are NOT.
 */
function evidenceChannelsFor(candidate: Candidate, findings: Finding[]): string[] {
  const channels: string[] = [];
  const source = findings.find((f) => f.id === candidate.fromFindingId);
  if (source) channels.push(source.kind === 'service' ? 'banner' : 'host-inventory');
  // A service finding on the same target that is NOT the source finding
  // counts as a second channel (independent probe result).
  const others = findings.filter(
    (f) => f.id !== candidate.fromFindingId && f.target === candidate.target && (f.kind === 'service' || f.kind === 'host')
  );
  if (others.length > 0) channels.push(others[0].kind === 'service' ? 'service-enum' : 'host-inventory');
  return Array.from(new Set(channels));
}

export function detect(candidates: Candidate[], findings: Finding[]): Promotion[] {
  const promotions: Promotion[] = [];
  for (const candidate of candidates) {
    const channels = evidenceChannelsFor(candidate, findings);
    if (channels.length >= 2) {
      promotions.push({
        candidate,
        channels,
        hypothesis: `${candidate.signature} on ${candidate.target} is plausible: ${channels.join(' + ')} agree.`,
      });
    }
  }
  return promotions;
}

// ---------------------------------------------------------------------------
// Stage 3 — Verifier
// ---------------------------------------------------------------------------

export interface Verification extends Promotion {
  verdict: 'confirmed' | 'inconclusive';
  verifierNote: string;
}

/**
 * Verification = the promotion PLUS a STRONGER evidence channel than
 * promotion demanded: explicit reachability/behavior on the same target —
 * a host-alive finding, or a service probe with captured evidence
 * (evidencePath). Banner text alone never confirms. Fail-closed: without
 * it, INCONCLUSIVE — and only CONFIRMED candidates ever become exploit
 * objectives.
 */
export function verify(promotions: Promotion[], findings: Finding[]): Verification[] {
  return promotions.map((p) => {
    const reachable = findings.some(
      (f) =>
        f.target === p.candidate.target &&
        f.id !== p.candidate.fromFindingId &&
        (f.kind === 'host' || (f.kind === 'service' && !!f.evidencePath))
    );
    return reachable
      ? { ...p, verdict: 'confirmed' as const, verifierNote: `independent reachability evidence on ${p.candidate.target} (${p.channels.join(' + ')})` }
      : { ...p, verdict: 'inconclusive' as const, verifierNote: 'no reachability evidence beyond banners — needs a liveness/behavior probe before exploitation' };
  });
}

// ---------------------------------------------------------------------------
// Store write-back — promoted findings persist with pipeline metadata
// ---------------------------------------------------------------------------

export function confirmedVulnFinding(
  engagementId: string,
  verification: Verification,
  createdBy: 'pipeline'
): Omit<import('../types').Finding, 'id' | 'createdAt'> {
  const pipeline: FindingPipeline = {
    stage: 'confirmed',
    candidateId: verification.candidate.id,
    cve: verification.candidate.cve,
    score: verification.candidate.score,
    channels: verification.channels,
  };
  return {
    engagementId,
    kind: 'vuln',
    label: `${verification.candidate.signature}${verification.candidate.cve ? ` (${verification.candidate.cve})` : ''} on ${verification.candidate.target}`,
    detail: JSON.stringify({ hypothesis: verification.hypothesis, verifierNote: verification.verifierNote, channels: verification.channels }),
    target: verification.candidate.target,
    mitreAttackIds: ['T1190'],
    pipeline,
    createdBy,
  };
}
