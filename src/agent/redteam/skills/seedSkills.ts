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
