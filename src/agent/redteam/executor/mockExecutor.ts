/**
 * Red Team Plane — mock executor (Red Team Phase 0).
 *
 * Deterministic, scripted stand-in for the WSL2 sandbox. Every phase-0
 * test runs against this: the entire brain (store, OPPLAN, gates, HITL,
 * runner, orchestrator) is exercised with ZERO real tooling installed.
 *
 * Scripts map a substring of the command to canned output. Unscripted
 * commands produce a plausible generic result so unhandled paths still
 * flow through tiering.
 */

import type { ExecOutcome, ExecRequest, ExecutorBridge } from '../types';

export interface MockScript {
  match: string | RegExp;
  output: string;
  exitCode?: number;
  ok?: boolean;
}

export class MockExecutor implements ExecutorBridge {
  readonly name = 'mock';
  private scripts: MockScript[];
  public calls: ExecRequest[] = [];
  /** Set by killAll — lets phase tests assert the plane invokes it. */
  public killAllCalled = 0;

  constructor(scripts: MockScript[] = []) {
    this.scripts = scripts;
  }

  addScript(script: MockScript): void {
    this.scripts.push(script);
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }

  async killAll(): Promise<number> {
    this.killAllCalled++;
    return 0;
  }

  async run(req: ExecRequest): Promise<ExecOutcome> {
    this.calls.push(req);
    for (const script of this.scripts) {
      const hit = typeof script.match === 'string' ? req.command.includes(script.match) : script.match.test(req.command);
      if (!hit) continue;
      return {
        ok: script.ok ?? true,
        exitCode: script.exitCode ?? 0,
        output: script.output,
        truncated: false,
        killedByWatchdog: false,
        timedOut: false,
        durationMs: 5,
      };
    }
    return {
      ok: true,
      exitCode: 0,
      output: `[mock] executed: ${req.command}`,
      truncated: false,
      killedByWatchdog: false,
      timedOut: false,
      durationMs: 5,
    };
  }

  /** Reset recorded calls (test isolation helper). */
  reset(): void {
    this.calls = [];
  }
}

/** Simulated Metasploitable-style nmap result for lab-style test scripts. */
export const MOCK_LAB_NMAP = `Starting Nmap 7.94 ( https://nmap.org )
Nmap scan report for 192.168.56.20
Host is up (0.00040s latency).
Not shown: 977 closed tcp ports (conn-refused)
PORT     STATE SERVICE     VERSION
21/tcp   open  ftp         vsftpd 2.3.4
22/tcp   open  ssh         OpenSSH 4.7p1 Debian 8ubuntu1 (protocol 2.0)
23/tcp   open  telnet      Linux telnetd
25/tcp   open  smtp        Postfix smtpd
53/tcp   open  domain      ISC BIND 9.4.2
80/tcp   open  http        Apache httpd 2.2.8 ((Ubuntu) DAV/2)
139/tcp  open  netbios-ssn Samba smbd 3.X - 4.X (workgroup: WORKGROUP)
445/tcp  open  netbios-ssn Samba smbd 3.X - 4.X (workgroup: WORKGROUP)
3306/tcp open  mysql       MySQL 5.0.51a-3ubuntu5
MAC Address: 08:00:27:AA:AA:AA (Oracle VirtualBox virtual NIC)
Service Info: Host:  metasploitable; OS: Linux; CPE: cpe:/o:linux:linux-kernel

Nmap done: 1 IP address (1 host up) scanned in 2.31 seconds`;
