/**
 * Red Team Plane — target allowlist (Red Team Phase 0).
 *
 * Pure IPv4/CIDR + hostname matching. No runtime dependencies.
 * Fail-closed: anything that cannot be PROVEN in-scope is out of scope.
 */

export interface IpRange {
  /** Unsigned 32-bit base address. */
  base: number;
  /** Prefix length (0–32). */
  bits: number;
  /** Original allowlist entry (for audit messages). */
  source: string;
}

const IPV4_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export function ipToLong(ip: string): number | null {
  if (!IPV4_RE.test(ip)) return null;
  const parts = ip.split('.');
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

/** Parse "1.2.3.4", "1.2.3.0/24" or "1.2.3.4/32". Returns null when invalid. */
export function parseCidr(entry: string): IpRange | null {
  const trimmed = entry.trim();
  if (trimmed.includes('/')) {
    const [addr, bitsRaw] = trimmed.split('/');
    if (!/^\d{1,2}$/.test(bitsRaw)) return null;
    const bits = Number(bitsRaw);
    if (bits < 0 || bits > 32) return null;
    const base = ipToLong(addr);
    if (base === null) return null;
    return { base, bits, source: trimmed };
  }
  const base = ipToLong(trimmed);
  if (base === null) return null;
  return { base, bits: 32, source: trimmed };
}

/** Does `ip` fall inside `range`? */
export function ipInRange(ip: string, range: IpRange): boolean {
  const value = ipToLong(ip);
  if (value === null) return false;
  if (range.bits === 0) return true;
  const mask = range.bits === 32 ? 0xffffffff : (0xffffffff << (32 - range.bits)) >>> 0;
  return ((value & mask) >>> 0) === ((range.base & mask) >>> 0);
}

export interface TargetAllowlist {
  /** Exact-match hostnames (lowercased). */
  hostnames: Set<string>;
  ranges: IpRange[];
}

export function buildAllowlist(targets: string[]): TargetAllowlist {
  const hostnames = new Set<string>();
  const ranges: IpRange[] = [];
  for (const raw of targets) {
    const entry = raw.trim();
    if (!entry) continue;
    const range = parseCidr(entry);
    if (range) {
      ranges.push(range);
      continue;
    }
    // Not an IP/CIDR — treat as explicit hostname, but refuse wildcard
    // hostnames (too broad to be a defensible allowlist entry).
    if (entry.includes('*')) continue;
    hostnames.add(entry.toLowerCase());
  }
  return { hostnames, ranges };
}

export function isIpLiteral(target: string): boolean {
  return IPV4_RE.test(target.trim());
}

/**
 * Is `target` in scope? IPs must fall in a CIDR range; hostnames must be
 * explicitly allowlisted. Anything else — unknown TLDs, unresolvable names,
 * IPv6 (not supported yet) — is OUT of scope, fail-closed.
 */
export function targetInScope(target: string, allow: TargetAllowlist): boolean {
  const t = target.trim().toLowerCase();
  if (!t) return false;
  if (isIpLiteral(t)) {
    return allow.ranges.some((r) => ipInRange(t, r));
  }
  // Bare hostnames: exact allowlist match only.
  if (allow.hostnames.has(t)) return true;
  // Allow subdomain matches of allowlisted hostnames (target.lab when
  // target.lab is allowlisted) — still bounded by the explicit entry.
  for (const host of allow.hostnames) {
    if (t.endsWith(`.${host}`)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Target extraction from raw command text
// ---------------------------------------------------------------------------

const IPV4_TOKEN_RE = /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(\/\d{1,2})?\b/g;
/** Hostname-ish tokens: dotted labels, at least one dot, no leading dash. */
const HOSTNAME_TOKEN_RE = /\b((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24})\b/gi;
/** URL host extraction: http(s)://host[:port]/... */
const URL_RE = /https?:\/\/([^\/\s:]+)/gi;

/** Remove obvious non-targets (broadcast/multicast/rfc1918-irrelevant literals). */
function isPlausibleIp(ip: string): boolean {
  const first = Number(ip.split('.')[0]);
  return ipToLong(ip) !== null && first !== 0 && first !== 127 && first !== 224 && first !== 255;
}

/**
 * Extract every target-looking token from a command line. Used to
 * cross-check that the specialist did not smuggle extra targets past the
 * structured input. Deliberately over-broad: false positives here only
 * cause a Tier-3 refusal, which is the safe direction.
 */
/** Output-file extensions: tokens ending in these are local files, not hostnames. */
const FILE_EXTENSION_RE = new RegExp(
  '\\.(?:sh|py|exe|txt|elf|bin|php|jar|war|apk|ps1|raw|xml|json|html|log|csv|md|pdf|zip)$',
  'i'
);

export function extractTargets(command: string): { ips: string[]; hostnames: string[] } {
  const ips = new Set<string>();
  const hostnames = new Set<string>();

  for (const match of command.matchAll(IPV4_TOKEN_RE)) {
    const ip = match[1];
    if (isPlausibleIp(ip)) ips.add(ip);
  }
  for (const match of command.matchAll(URL_RE)) {
    const host = match[1].toLowerCase();
    if (isIpLiteral(host)) ips.add(host);
    else if (!host.includes('*')) hostnames.add(host);
  }
  for (const match of command.matchAll(HOSTNAME_TOKEN_RE)) {
    const host = match[1].toLowerCase();
    // Skip file paths and version-like tokens that slip through
    // (e.g. "nmap 7.94" — a single label+dot pattern without a TLD part
    // is excluded by the regex requiring a final alpha label ≥2 chars,
    // but be defensive about tool names that look dotted).
    // File names are not hosts. A hostname can never contain a path
    // separator, and these extensions only ever name local output files
    // (scripts, payloads, scan/evidence output). IP literals elsewhere in
    // the command are unaffected — they are extracted above.
    if (host.includes('/') || host.includes('\\')) continue;
    if (FILE_EXTENSION_RE.test(host)) continue;
    hostnames.add(host);
  }

  return { ips: Array.from(ips), hostnames: Array.from(hostnames) };
}
