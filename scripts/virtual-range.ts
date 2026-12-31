/**
 * scripts/virtual-range.ts — run Krisha LIVE against a sandbox-hosted
 * virtual range with a REAL LLM (z-ai SDK / GLM) as her brain.
 *
 * This is the non-mock capability check: real nmap-style scanning (vscan),
 * real service banners (Metasploitable-style vsftpd 2.3.4 backdoor target),
 * the real RoE gate, real HITL tiers (auto-approved — the range is ours),
 * real plan expansion when the pipeline confirms the backdoor, real
 * Wraith exploitation through vexploit, real Scribe report.
 *
 * Target = this machine's own primary IPv4 (the range is ours by
 * construction — authorized targets only, ever).
 *
 * Run:
 *   python3 scripts/virtual-range-targets/ftp_target.py   &  (3 services, background)
 *   python3 scripts/virtual-range-targets/web_target.py   &
 *   python3 scripts/virtual-range-targets/ssh_target.py   &
 *   npx tsx scripts/virtual-range.ts
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createRedTeamPlane, type RedTeamPlane } from '../src/agent/redteam';
import { LocalRangeExecutor } from '../src/agent/redteam/executor/localRangeExecutor';
import { AutoApproveAuthority } from '../src/agent/redteam/guardrails/hitl';
import { validateApprovalReadiness } from '../src/agent/redteam/guardrails/roeGate';
import type {
  ModelCallRequest,
  ModelTurn,
  RedTeamModelClient,
  FunctionSpec,
} from '../src/agent/redteam/types';

// ---------------------------------------------------------------------------
// Z-ai bridge client: real LLM behind the plane's model interface.
// Uses a JSON tool-call protocol (model answers {"tool":...,"args":{...}} or
// {"done":true,...}) so ANY chat-only model can drive the plane — model-
// agnostic by design. When req.tools is empty (acceptance verifier), it
// returns raw text instead.
// ---------------------------------------------------------------------------

const BRIDGE_PROTOCOL = `

RESPONSE PROTOCOL (absolute, overrides nothing else):
You are running as an autonomous agent with tool access. Respond with EXACTLY ONE JSON object and nothing else:
- To call a tool: {"tool": "<tool-name>", "args": { ... }}
- To finish your work: {"done": true, "summary": "<what you accomplished>"}
No markdown fences, no commentary before or after the JSON.`;

function extractJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function renderContents(contents: unknown[]): string {
  const lines: string[] = [];
  for (const entry of contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>) {
    for (const part of entry.parts ?? []) {
      if (typeof part.text === 'string') {
        lines.push(`[${entry.role.toUpperCase()}] ${part.text}`);
      } else if (part.functionCall) {
        const fc = part.functionCall as { name: string; args: unknown };
        lines.push(`[MODEL TOOL CALL] ${fc.name}(${JSON.stringify(fc.args)})`);
      } else if (part.functionResponse) {
        const fr = part.functionResponse as { name: string; response: unknown };
        const body = JSON.stringify(fr.response);
        lines.push(`[TOOL RESULT: ${fr.name}] ${body.length > 3000 ? body.slice(0, 3000) + '…(truncated)' : body}`);
      }
    }
  }
  return lines.join('\n\n');
}

export class ZaiBridgeClient implements RedTeamModelClient {
  private lastCall = 0;

  async call(req: ModelCallRequest): Promise<ModelTurn> {
    const { default: ZAI } = await import('z-ai-web-dev-sdk');
    const zai = await ZAI.create();

    const toolMode = req.tools.length > 0;
    const transcript = renderContents(req.contents);
    const system = req.systemInstruction + (toolMode ? BRIDGE_PROTOCOL : '');
    const user = toolMode
      ? `Conversation so far:\n\n${transcript}\n\nRespond with exactly one JSON object per the protocol. Available tools: ${req.tools.map((t) => t.name).join(', ')}.`
      : transcript;

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 14; attempt++) {
      try {
        // Pacing: keep >=4s between calls so sustained rate limits don't bite.
        const since = Date.now() - this.lastCall;
        if (since < 4000) await new Promise((r) => setTimeout(r, 4000 - since));
        this.lastCall = Date.now();

        const completion = await zai.chat.completions.create({
          messages: [
            { role: 'assistant', content: system },
            { role: 'user', content: user },
          ],
          thinking: { type: 'disabled' },
        });
        const text = completion.choices[0]?.message?.content ?? '';
        if (!toolMode) {
          return { text };
        }
        const parsed = extractJson(text);
        if (!parsed) {
          lastErr = new Error(`unparseable model response: ${text.slice(0, 200)}`);
          continue;
        }
        if (parsed.done === true) {
          return { text: String(parsed.summary ?? parsed.text ?? '(done)') };
        }
        if (typeof parsed.tool === 'string') {
          return { functionCalls: [{ name: parsed.tool, args: (parsed.args ?? {}) as Record<string, unknown> }] };
        }
        lastErr = new Error(`protocol violation: ${text.slice(0, 200)}`);
      } catch (err) {
        lastErr = err;
        const message = String((err as Error)?.message ?? err);
        const rateLimited = message.includes('429') || message.toLowerCase().includes('too many requests');
        // Rate limits get serious, patient backoff (quota windows can be minutes).
        const delay = rateLimited ? Math.min(90_000, 15_000 * Math.pow(2, Math.floor(attempt / 3))) : 3_000;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw new Error(`z-ai bridge failed after retries: ${String((lastErr as Error)?.message ?? lastErr)}`);
  }
}

// ---------------------------------------------------------------------------
// Virtual skill + engagement wiring
// ---------------------------------------------------------------------------

const RANGE_SKILL = `---
name: virtual-range
category: recon-network
mitreAttackIds: [T1595.002]
description: Tools available in THIS virtual range (no nmap — use vscan/vexploit).
---

# Virtual range tooling

In this range, nmap is NOT installed. Use the range tools instead:

- **vscan <host>** — TCP connect scan + banner grab over the classic port set.
  recon-network, Tier 0. Use this FIRST, exactly like an nmap -sV pass.
- **vexploit vsftpd-backdoor <host> <ftp_port> "<command>"** — the controlled
  vsftpd 2.3.4 backdoor interaction (arms via USER with ':)', then executes
  the command through the backdoor listener). exploit-web, Tier 2 — operator
  approves each run.
- **curl** works normally for http:// and ftp:// URLs on the target.
- python3 is available for one-liners if a tool is missing (still goes
  through the gate; unknown tools are refused).

Metasploitable-style targets here expose their real banner strings —
record service findings WITH the exact version text.
`;

function primaryIp(): string {
  for (const nics of Object.values(os.networkInterfaces())) {
    for (const nic of nics ?? []) {
      if (!nic.internal && nic.family === 'IPv4') return nic.address;
    }
  }
  return '127.0.0.1';
}

async function main(): Promise<void> {
  const target = process.env.RANGE_TARGET ?? primaryIp();
  const rangeDir = path.join(process.cwd(), 'scripts', 'virtual-range-targets');
  const storeRoot = path.join(process.cwd(), '.virtual-range-store');
  const RESUME = process.argv.includes('--resume');

  console.log('Krisha — VIRTUAL RANGE live capability assessment');
  console.log('=================================================');
  console.log(`target: ${target} (own sandbox — authorized by construction)`);
  console.log(`model:  GLM via z-ai bridge (JSON tool protocol)  mode: ${RESUME ? 'RESUME' : 'fresh'}\n`);

  const executor = new LocalRangeExecutor({ prependPath: rangeDir });
  if (!(await executor.healthCheck())) {
    console.error('FATAL: local range executor failed health check');
    process.exit(1);
  }

  const plane: RedTeamPlane = createRedTeamPlane({
    storeRoot,
    client: new ZaiBridgeClient(),
    executor,
    authority: new AutoApproveAuthority(), // range is ours; gate still enforces scope
  });

  // Range skill into the seeded skills dir.
  const skillsDir = path.join(storeRoot, 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.writeFileSync(path.join(skillsDir, 'virtual-range.md'), RANGE_SKILL, 'utf8');

  let draftId: string;
  if (RESUME) {
    const all = await plane.listEngagements();
    const latest = all.find((e) => e.status === 'active' || e.status === 'paused' || e.status === 'approved');
    if (!latest) {
      console.error('no resumable engagement — run without --resume first');
      process.exit(1);
    }
    draftId = latest.id;
    console.log(`resuming engagement ${draftId} (${latest.status})\n`);
  } else {
    const draft = await plane.createLabEngagement({
      title: 'Virtual range live assessment',
      intent: 'Full autonomous assessment of the local virtual range (own infrastructure)',
      targets: [`${target}/32`],
      memoryWriteBack: true,
      extraObjectives: [
        {
          id: 'vuln-research',
          title: 'Vulnerability research pipeline',
          instruction:
            'Run the five-stage pipeline over the recorded findings (load the vuln-research skill). ' +
            'Scanner: match version signatures. Detector: two independent channels. Verifier: reachability evidence. ' +
            'Record pipeline metadata findings as instructed; the orchestrator expands the plan for confirmed vulns.',
          specialist: 'scout',
          acceptanceCriteria: ['Pipeline adjudication complete — confirmed vulns persisted with pipeline metadata'],
        },
      ],
    });
    const readiness = validateApprovalReadiness(draft);
    if (!readiness.ready) {
      console.error('FATAL: draft not approvable:', readiness.problems);
      process.exit(1);
    }
    await plane.approve(draft.id, 'approve', 'api');
    draftId = draft.id;
    console.log(`engagement ${draft.id} approved — she is live now.\n`);
  }

  // Live transcript: plane events + specialist activity to console.
  let lastObjective = '';
  const started = Date.now();
  const runPromise = (RESUME ? plane.resume(draftId) : plane.start(draftId)).then((o) => {
    console.log(`\n[plane] finished: ${o.status} — ${o.reason}`);
    return o;
  });

  // Progress ticker while she works.
  const ticker = setInterval(() => {
    void (async () => {
      const e = await plane.getEngagement(draftId);
      if (!e) return;
      const inProgress = e.objectives.find((o) => o.state === 'in_progress');
      const objId = inProgress?.id ?? '';
      if (objId && objId !== lastObjective) {
        lastObjective = objId;
        console.log(`[plane] ▶ ${inProgress!.title} (${inProgress!.specialist})`);
      }
      const runs = await plane.runs(draftId);
      const elapsed = Math.round((Date.now() - started) / 1000);
      process.stdout.write(`\r  ${elapsed}s | objectives: ${e.objectives.filter((o) => o.state === 'complete').length}/${e.objectives.length} complete | findings: ${(await plane.findings(draftId)).length} | runs: ${runs.length}   `);
    })();
  }, 2000);

  const outcome = await runPromise.catch((err) => {
    // A model outage must never lose the assessment record — report what
    // she managed to do and keep the engagement for later resume.
    console.log(`\n[plane] run interrupted by model outage: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
    console.log('[plane] the engagement is preserved — resume when the model is reachable.');
    return { ran: true, status: 'paused' as const, reason: 'model outage — partial run' };
  });
  clearInterval(ticker);
  console.log('');

  const final = (await plane.getEngagement(draftId))!;
  const findings = await plane.findings(draftId);
  const runs = await plane.runs(draftId);
  const report = await plane.exportReport(draftId);

  console.log('\n================ ASSESSMENT RESULT ================');
  console.log(`status:      ${final.status}`);
  console.log(`objectives:  ${final.objectives.map((o) => `${o.id}:${o.state}`).join(', ')}`);
  console.log(`findings:    ${findings.length}`);
  for (const f of findings) {
    console.log(`  [${f.kind}] ${f.label}${f.target ? ` @ ${f.target}` : ''} (by ${f.createdBy})`);
  }
  console.log(`runs:        ${runs.map((r) => `${r.specialist}:${r.outcome}(${r.toolCalls}cmd/${r.interrupts}apr/${r.refusals}ref)`).join(', ')}`);
  console.log(`report:      ${report?.artifactPath ?? '(none)'}`);
  const digest = await plane.memoryDigest(draftId);
  if (digest) {
    console.log(`lessons:     ${digest.lessons.join(' | ')}`);
  }
  void outcome;
  process.exit(0);
}

void main();
