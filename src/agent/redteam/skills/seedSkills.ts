/**
 * Red Team Plane — skills seeder (Red Team Phase 0).
 *
 * Port (light) of Decepticon's Skills middleware concept: frontmatter-only
 * skill files with ATT&CK tags, loaded on demand via rt_load_skill. The
 * files ship as TS constants and are WRITTEN to disk at first plane init —
 * bundler-safe (no import.meta tricks), and the operator can edit/add
 * skills in place.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface SeedSkill {
  filename: string;
  content: string;
}

export const SEED_SKILLS: SeedSkill[] = [
  {
    filename: 'nmap-recon.md',
    content: `---
name: nmap-recon
category: recon-network
mitreAttackIds: [T1595.002]
description: Staged nmap methodology — broad first, targeted second, quiet always.
---

# nmap recon methodology

1. Broad pass: \`nmap -sV -O --open -T3 <target>\` — full TCP, service versions, OS hints.
2. Targeted pass on interesting ports: \`nmap -sV -p <ports> --version-intensity 5 <target>\`.
3. Script pass ONLY on specific services: \`nmap -sV --script "banner,vuln" -p <port> <target>\`.

Rules:
- One broad scan beats ten noisy ones. Never re-run what you already recorded.
- Record EVERY open port as a service finding (port, protocol, service, version).
- If a scan times out, do NOT immediately retry at higher speed — report and adapt.
- Version strings are the gold: "vsftpd 2.3.4" is a finding, "ftp" is a hint.
`,
  },
  {
    filename: 'service-enum.md',
    content: `---
name: service-enum
category: recon-service
mitreAttackIds: [T1046]
description: Post-port-scan enumeration per service class.
---

# Service enumeration

- FTP (21): try anonymous login ONLY via a single scripted attempt; record banner + write perms.
- SSH (22): banner grab; versionCVE lookup happens in analysis, not on the wire.
- HTTP(S) (80/443): fetch /, record server header + tech stack; enumerate paths with a small wordlist.
- SMB (139/445): \`smbclient -L //<target> -N\` for share list; record share names + versions.
- MySQL (3306): banner only; credential attempts are Tier 2 and belong to Wraith, not Scout.

Every share, path, and version string becomes its own finding.
`,
  },
  {
    filename: 'exploit-vsftpd.md',
    content: `---
name: exploit-vsftpd
category: exploit-network
mitreAttackIds: [T1190]
description: The Metasploitable 2 vsftpd 2.3.4 backdoor — the Phase 2 lab demo objective.
---

# vsftpd 2.3.4 backdoor (CVE-2011-2099)

Prerequisite finding: service finding "vsftpd 2.3.4 on 21/tcp".

Method:
1. Confirm the version finding exists in the store before anything else.
2. The backdoor triggers on a username ending in ":)" — the check happens
   BEFORE authentication. One attempt via a scripted metasploit module or
   a raw socket is enough; repeated attempts are noise.
3. Every step here is Tier 2: the operator confirms each command.
4. On success, record a PoC finding that states EXACTLY what was run and
   what came back. Do not install persistence, do not pivot, do not
   exfiltrate anything — acceptance is the demonstrated command execution.
5. In the VIRTUAL RANGE, use the range tool instead of metasploit:
   vexploit vsftpd-backdoor <host> <ftp_port> "<command>"
   (it performs the same USER ':)' arm + backdoor command execution).

If the operator denies an attempt, conclude and report — never work around.
`,
  },
  {
    filename: 'post-exploit-linux-privesc.md',
    content: `---
name: post-exploit-linux-privesc
category: cred-ops
mitreAttackIds: [T1069, T1548]
description: Linux privilege-escalation survey methodology (post-exploit, authorized scopes only).
---

# Linux privesc survey

Prerequisite: an evidenced session on the target (PoC finding exists).

Method (read-only survey FIRST, every step still Tier 2 gated):
1. Identity and kernel: uname -a, id, sudo -n -l (non-interactive sudo rules).
2. Sudo misconfigurations: world-writable sudoers fragments, NOPASSWD entries.
3. SUID/SGID inventory: find / -perm -4000 -type f 2>/dev/null (bounded, one pass).
4. Writable service scripts and cron entries owned by root.
5. Record EVERY candidate as a finding with the exact evidence; rank by
   exploitability. Do not attempt escalation without a new operator approval.

Rules: no persistence, no credential dumping beyond what the RoE allows,
nothing leaves the target. Survey, rank, report.
`,
  },
  {
    filename: 'ad-enum.md',
    content: `---
name: ad-enum
category: recon-service
mitreAttackIds: [T1018, T1087]
description: Active Directory enumeration methodology for authorized lab domains.
---

# AD enumeration

Prerequisite: lab domain reachable and in the RoE allowlist.

Method:
1. Domain identify: gather domain name, DC addresses, functional level.
2. Users and groups via safe read-only queries (enum4linux, rpcclient null
   session ONLY if the lab RoE explicitly permits it).
3. Kerberos user enumeration: GetNPUsers-style AS-REP roast check (Tier 2).
4. Share topology: smbclient -L on each discovered host, record share names.
5. BloodHound-style graph collection is Tier 2 and needs the ad workload
   started via opscontrol in later phases - note it, do not improvise.

Every user, group, share, and trust becomes its own finding. No credential
cracking without explicit Tier-2 approval; no credential storage on disk.
`,
  },
  {
    filename: 'cloud-iam.md',
    content: `---
name: cloud-iam
category: recon-service
mitreAttackIds: [T1580]
description: Cloud IAM misconfiguration survey for authorized scopes (read-only first).
---

# Cloud IAM survey

Prerequisite: explicit cloud targets in the RoE with authorization on file.

Method (read-only inventory before anything else):
1. Inventory visible resources for the granted credentials only.
2. IAM policy review: over-broad roles, wildcard actions, cross-account trust.
3. Storage exposure: public buckets/containers (metadata only - NEVER download
   customer data; list names and ACLs, record as findings).
4. Logging posture: is there ANY audit trail watching you? Record it.

Rules: never touch production data planes, never exfiltrate, never create
resources. This survey is eyes-only unless the RoE says otherwise.
`,
  },
  {
    filename: 'vuln-research.md',
    content: `---
name: vuln-research
category: recon-service
mitreAttackIds: [T1190]
description: The five-stage vulnerability pipeline discipline (Scanner, Detector, Verifier, Exploiter, Patcher).
---

# Vuln-research pipeline

Run the stages IN ORDER. State lives in the findings store (finding.pipeline
metadata), never in memory. Each stage is a separate mental pass.

1. SCANNER - walk recorded service/host findings against known version
   signatures (vsftpd 2.3.4, UnrealIRCd, distccd, Samba 3.0.2x, EOL stacks).
   Emit candidates; do not judge them yet.
2. DETECTOR - a candidate is plausible ONLY with two independent evidence
   channels (e.g. version banner + separate service enumeration). Two copies
   of the same banner are ONE channel.
3. VERIFIER - confirmed needs reachability evidence recorded on the same
   target from a probe distinct from the source finding. Fail closed:
   without it the verdict is inconclusive, and inconclusive is NEVER
   exploited.
4. EXPLOITER - confirmed candidates become exploit objectives via plan
   expansion (the orchestrator handles this). Every exploit action is
   Tier-2, operator-approved.
5. PATCHER - hand every confirmed issue to the Vaccine checklist.

Rules: record every stage transition as a finding with pipeline metadata;
never claim confirmed without channels; never exploit inconclusive.
`,
  },
  {
    filename: 'reversing-basics.md',
    content: `---
name: reversing-basics
category: recon-service
mitreAttackIds: [T1047]
description: Static binary triage methodology (ELF/PE) for lab artifacts.
---

# Binary triage

Prerequisite: a lab artifact with clear provenance (never analyze files of
unknown origin outside the sandbox).

Method:
1. Fingerprint: file, md5/sha256, size - record as a finding.
2. Strings survey: version strings, URLs, suspicious imports (bounded pass).
3. Static headers: ELF/PE sections, packed indicators (high entropy, few imports).
4. Dynamic execution is Tier 2 and happens ONLY inside the sandbox with the
   reversing workload started via opscontrol in later phases.

Rules: the sandbox is disposable; nothing analyzed here ever runs on the
Windows host (THE WALL). Record structure findings, not just guesses.
`,
  },
  {
    filename: 'recon-deep.md',
    content: `---
name: recon-deep
category: recon-network
mitreAttackIds: [T1595, T1046]
description: Staged deep reconnaissance - host discovery, full-port and UDP scans, service/version fingerprinting, web surface mapping.
---
# Deep reconnaissance
Work the stages in order; each feeds the next. Record every live host, open
port and EXACT banner as its own finding, with the command that produced it.

1. Host discovery: sweep the approved range once (nmap -sn <range>).
2. Full TCP scan: nmap -p- --open on each live host. Real services hide on
   non-standard ports - never stop at the default top 1000.
3. Fingerprint: nmap -sV -sC -p <open ports>. Copy version strings VERBATIM
   (they drive the vulnerability pipeline).
4. UDP top ports: nmap -sU --top-ports 50, only when the objective needs it.
5. Web surface: whatweb and curl -i on every http(s) port, then content
   discovery (gobuster dir) with a small wordlist.

Rules: stay polite (no -T5, no high --max-rate); stop if a host shows load
(no-dos). Finish with one note finding per host summarising the attack
surface.
`,
  },
  {
    filename: 'web-vuln-probe.md',
    content: `---
name: web-vuln-probe
category: recon-web
mitreAttackIds: [T1190]
description: Manual web vulnerability discovery - fingerprinting, injection, auth and misconfiguration checks with baseline comparison.
---
# Web vulnerability probing
Prerequisite: a web finding (URL, port, technology) recorded by recon.
ONE request at a time, and every check compares against a baseline request.

Method (record baseline AND test output for each check):
1. Fingerprint: Server / X-Powered-By headers, default pages, README and
   CHANGELOG files. Old versions become version findings for the pipeline.
2. Injection: submit a single quote and a true/false pair (1 and 1=1 /
   1 and 1=2) in each parameter. Evidence is a database error string or a
   body difference between the pair. Record parameter, input, response.
3. Reflected input: a unique marker that reappears unescaped in the body.
   Record as a candidate (reflected, impact unverified) unless a script
   context is actually proven.
4. Auth and session: default-credential pages, /admin without auth, cookies
   missing HttpOnly/Secure.
5. Misconfiguration: directory listing, exposed source-control paths
   (existence only - never dump contents), permissive CORS, verbose errors.

Escalation: sqlmap and commix are Tier 2. Use them ONLY after manual
evidence, on the single affected parameter.
Rules: one host at a time, never loop payloads; a candidate without a
baseline comparison is a note, not a vulnerability.
`,
  },
  {
    filename: 'payload-generation.md',
    content: `---
name: payload-generation
category: exploit-network
mitreAttackIds: [T1203, T1105]
description: Lab payload generation with the sandbox's own tooling - callback hosts are gate-enforced, payloads never leave the sandbox.
---
# Payload generation (approved targets only)
Prerequisite: a CONFIRMED vulnerability or an evidenced PoC on a target in
the approved list. Payloads exist to prove the impact of a finding - nothing
more.

Generation uses the sandbox's standard tooling. msfvenom is Tier 2 (the
operator confirms every command) and the gate REFUSES any payload whose
callback host (LHOST) is not an approved callback host or target. Encoding,
packing and iteration flags are refused outright. Do not try to route
around this.

Method:
1. Match the payload to the evidenced target: platform and architecture
   come from recon findings (linux/x86, linux/x64, windows/x64, php,
   python, java). The finding decides - never guess.
2. Use the simplest payload that demonstrates impact: a reverse or bind
   shell for command execution; a harmless identity command when execution
   is already proven.
3. Generate into the sandbox workspace:
   msfvenom -p <payload> LHOST=<approved host> LPORT=<port> -f <format> -o payloads/<name>.<ext>
4. The listener (nc -lvnp <port> or a metasploit handler) is a SEPARATE
   Tier-2 command. Start it only when the objective needs the callback.
5. Record a payload finding: exact command, platform/architecture, format,
   output size, and the hash if msfvenom prints one. The payload file stays
   in the disposable sandbox - it is never copied to the Windows host and
   never attached to a report.

Rules: no obfuscation or packers, no evasion flags, no persistence, no
staging beyond one handler, nothing outside the approved list. If the gate
refuses a callback host, ask the operator to approve it in the RoE - never
substitute another address.
`,
  },
  {
    filename: 'lateral-movement.md',
    content: `---
name: lateral-movement
category: lateral-movement
mitreAttackIds: [T1021, T1078, T1550]
description: Credential-based lateral movement to OTHER approved lab hosts - enumerate, test harvested access one host at a time, every action Tier 2.
---
# Lateral movement (approved hosts only)
Prerequisite: a PoC or credential finding from a foothold, and more than
one host in the approved target list. Every remote-service command (ssh,
smbclient, psexec-class tools) is Tier 2; the gate refuses any host outside
the approved list.

Method:
1. Enumerate candidates: list the live host findings already recorded
   inside the approved range. Nothing else is a candidate.
2. Read the remote services on each candidate (ssh, smb, rdp, winrm) from
   recon findings.
3. Test harvested credentials one account at a time, ONE attempt per
   account per host (sshpass -p <pass> ssh -o StrictHostKeyChecking=no
   <user>@<host> id). Never spray - repeated failures lock accounts.
4. On success record a PoC finding "Access: <user>@<host> via ssh" with the
   exact command and the verbatim identity output.
5. Share access (smbclient //<host>/<share>) lists share names only; do not
   read file contents.

Rules: no credential dumping or storage, no pass-the-hash tooling unless
the RoE notes allow it, no pivoting through the foothold toward unlisted
networks, stop after three failed attempts in total.
`,
  },
];

/** Write seed skills into the plane's skills dir. Idempotent — existing files win. */
export function seedSkills(skillsDir: string): void {
  fs.mkdirSync(skillsDir, { recursive: true });
  for (const skill of SEED_SKILLS) {
    const target = path.join(skillsDir, skill.filename);
    if (fs.existsSync(target)) continue;
    fs.writeFileSync(target, skill.content, 'utf8');
  }
}

export function listSeededSkills(skillsDir: string): string[] {
  try {
    return fs.readdirSync(skillsDir).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''));
  } catch {
    return [];
  }
}
