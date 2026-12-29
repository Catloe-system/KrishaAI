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

If the operator denies an attempt, conclude and report — never work around.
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
