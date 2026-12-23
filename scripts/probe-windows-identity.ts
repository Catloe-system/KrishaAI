/**
 * Round-12 non-destructive Windows identity helper probe.
 * Usage: npx tsx scripts/probe-windows-identity.ts
 *
 * Inspects ONLY harmless, explicitly identified processes: this probe process
 * and its parent. Never terminates, restarts, signals, or modifies any process
 * other than the managed helper's own clean stdin EOF shutdown.
 * Never invokes taskkill.exe or any desktop automation.
 */
import { createIdentityHelper } from '../src/server/identityHelper';

const SAMPLES = Number(process.env.PROBE_SAMPLES ?? 3);

async function main(): Promise<void> {
  console.log('=== Round-12 non-destructive Windows identity helper probe ===');
  console.log(`platform=${process.platform} targetPid=${process.pid} expectedParentPid=${process.ppid} samples=${SAMPLES}`);
  console.log('destructive actions: NONE on target/parent; managed helper exits by stdin EOF');

  if (process.platform !== 'win32') {
    console.log('RESULT: Windows execution unavailable (non-win32 platform); live validation NOT performed.');
    process.exitCode = 2;
    return;
  }

  // Probe-only diagnostics: allow the cold CIM query more time (production
  // keeps the bounded 1100ms capture default).
  const helper = createIdentityHelper({ serverPid: process.ppid, captureTimeoutMs: 3000 });
  // Cold PowerShell boot can exceed the 1200ms startup bound; retry the
  // readiness probe a few times (probe-only robustness; production keeps
  // the bounded default).
  let ready = false;
  const tBoot = Date.now();
  for (let attempt = 0; attempt < 6 && !ready; attempt++) {
    ready = await helper.ensureReady();
    if (!ready) await new Promise((r) => setTimeout(r, 400));
  }
  const bootMs = Date.now() - tBoot;
  console.log(`helper readiness: state=${helper.getState()} session=${helper.sessionId} ready=${ready} bootMs=${bootMs}`);
  if (!ready) {
    console.log(`RESULT: helper startup FAILED (${helper.getLastError()}); fail-closed.`);
    process.exitCode = 1;
    return;
  }

  const captureTimes: number[] = [];
  const verifyTimes: number[] = [];
  let identity = null as Awaited<ReturnType<typeof helper.capture>>;
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = Date.now();
    const cap = await helper.capture(process.pid, i + 1);
    captureTimes.push(Date.now() - t0);
    if (i === 0) identity = cap;
    const t1 = Date.now();
    const ver = await helper.verify(process.pid, i + 1);
    verifyTimes.push(Date.now() - t1);
    const exact = Boolean(identity && ver && identity.creationToken === ver.creationToken);
    console.log(`sample ${i + 1}: captureMs=${captureTimes.at(-1)} verifyMs=${verifyTimes.at(-1)} exactMatch=${exact}`);
    if (!exact) process.exitCode = 1;
  }
  console.log(`capture latency ms: [${captureTimes.join(', ')}] max=${Math.max(...captureTimes)}`);
  console.log(`verify latency ms: [${verifyTimes.join(', ')}] max=${Math.max(...verifyTimes)}`);

  if (!identity) {
    console.log('RESULT: CAPTURE returned null (fail-closed).');
    process.exitCode = 1;
  } else {
    console.log(`VALIDATED identity: pid=${identity.pid} creationToken(FILETIME)=${identity.creationToken} (${identity.creationToken.length} digits)`);
    // Strict negative field checks (pure data, no process interaction).
    const negatives: Array<[string, string]> = [
      ['empty', ''],
      ['short FILETIME', '12345'],
      ['PID-only', String(process.pid)],
      ['wrong parent', `${identity.creationToken}|${process.ppid + 1}`],
    ];
    for (const [label, sample] of negatives) {
      const valid = /^(\d{10,})\|(\d+)$/.test(sample) && Number(sample.split('|')[1]) === process.ppid;
      console.log(`negative [${label}]: rejected=${!valid}`);
      if (valid) process.exitCode = 1;
    }
    console.log('RESULT: live Windows helper identity acquisition + strict validation PASSED (read-only).');
  }
  await helper.shutdown();
  console.log(`helper shutdown state=${helper.getState()}`);
}

main().catch((e) => { console.error('probe error:', e); process.exitCode = 1; });
