# Blue Team Plane - seed detection rules

Fail-closed JSONL, loaded with `loadRulesFile` (one rule per line, blank
lines skipped). Format is AutoBot-compatible
(https://github.com/BitterSecurity/AutoBot, Apache-2.0): the web set follows
their `sample-web-rules.jsonl` shape (`match` bootstrap form and
`selections`/`condition` form, `re:` = case-insensitive regex, otherwise
case-insensitive substring). Krisha's superset keys (`count`, `withinSeconds`,
`groupBy`) add sliding-window aggregation AutoBot's per-event matcher does
not have - see `range-ssh-auth-failure-burst` for the canonical example.

Files:

- `web-rules.jsonl` - generic HTTP attack surface probes (fields: `uri`,
  `user_agent`, `raw`). Field resolution is attrs first, then top-level
  event fields (`source`, `target`, `kind`, `severity`, `raw`).
- `range-rules.jsonl` - the virtual range / Metasploitable-style lab:
  vsftpd 2.3.4 backdoor arm + connect-back, SSH auth-failure burst, anonymous
  FTP, generic web probes.

Both files must load clean through `loadRulesFile` (checked by
`scripts/phase-blue-0.check.ts`). Rules are observations, never confirmed
incidents.
