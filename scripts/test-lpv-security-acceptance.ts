/**
 * LPV security acceptance suite — measurable pass/fail criteria.
 *
 * Scope:
 *  A. Isolation, least privilege, lifecycle [ISOLATED STORE]
 *  B. Encryption at rest, key zeroing, DPAPI [ISOLATED STORE + REAL DPAPI]
 *  C. Access control: challenges, single-use grants, stop invalidation [SIMULATED CORE]
 *  D. Concurrency, auto-lock, emergency-stop recovery [SIMULATED CORE]
 *  E. Corrupted storage, backup recovery, restart, audit tamper [CHILD PROCESSES]
 *  F. Live server route enforcement [LOCAL ISOLATED SERVER PROCESS]
 *
 * Labelling: Windows DPAPI operations are real-machine calls on the isolated
 * store. Browser/CDP fill typing is NOT exercised here; it is covered by
 * scripts/test-lpv-security.ts (real local browser) and is listed as a
 * separately verified area in the assessment. No external network is used.
 *
 * Run: npx tsx scripts/test-lpv-security-acceptance.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startLiveServer } from './lib/spfLiveServer';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(cond: boolean, label: string): void {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    failures.push(label);
    console.log(`  ✗ ${label}`);
  }
}

async function assertRejectsKind(
  fn: () => unknown,
  label: string,
  acceptedKinds: string | string[]
): Promise<void> {
  const kinds = Array.isArray(acceptedKinds) ? acceptedKinds : [acceptedKinds];
  try {
    await fn();
    assert(false, `${label} (no rejection)`);
  } catch (err) {
    const kind = String((err as { kind?: unknown })?.kind ?? '');
    assert(kinds.includes(kind), `${label} [${kind || 'no-kind'}]`);
  }
}

function assertThrows(fn: () => unknown, label: string): void {
  try {
    fn();
    assert(false, `${label} (no throw)`);
  } catch {
    assert(true, label);
  }
}

function section(name: string): void {
  console.log(`\n== ${name} ==`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-lpv-accept-'));
const fsRoots = path.join(tmp, 'fsroots');
const storeDir = path.join(tmp, 'e5store');
fs.mkdirSync(fsRoots, { recursive: true });
process.env.KRISHA_FS_ROOTS = fsRoots;
process.env.KRISHA_SANDBOX_DIR = storeDir;
process.env.KRISHA_RECOVERY_PIPE_PATH = `\\\\.\\pipe\\krisha-lpv-accept-${process.pid}-${Date.now()}`;

const lpvDir = path.join(storeDir, 'lpv');
const VAULT_FILE = path.join(lpvDir, 'vault.json');
const VAULT_BAK = path.join(lpvDir, 'vault.json.bak');
const KEY_FILE = path.join(lpvDir, 'key.blob');
const ACCOUNT_FILE = path.join(lpvDir, 'account.json');
const AUDIT_FILE = path.join(lpvDir, 'audit', 'lpv-audit.jsonl');

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LPV_CORE_TS = pathToFileURL(path.join(projectRoot, 'lpvCore.ts')).href;
const tsxCli = path.join(projectRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

// Synthetic credentials only.
const SYN_USER = 'accept-user@example.test';
const SYN_PASS = 'FAKE-LpvAccept-Passw0rd-77!';
const SYN_NOTE = 'synthetic note only';
const STOP_CRED = 'Accept-Stop-Cred-987!';

const safety = await import('../serverSafety');
const lpv = await import('../lpvCore');
const dpapi = await import('../lpvDpapi');

function tokenFor(challengeId: string): string {
  const v = lpv.listPendingChallenges().find((c) => c.challengeId === challengeId);
  if (!v) throw new Error(`challenge not pending: ${challengeId}`);
  return v.decisionToken;
}

function runChild(scriptPath: string, env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsxCli, scriptPath], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    child.stdout!.on('data', (d) => (out += String(d)));
    child.stderr!.on('data', (d) => (out += String(d)));
    child.on('exit', (code) => resolve({ code: code ?? 1, out }));
  });
}

// ===========================================================================
section('A. Isolation, least privilege, vault lifecycle [ISOLATED STORE]');
// ===========================================================================
{
  const s0 = lpv.getVaultStatus();
  assert(s0.state === 'UNINITIALIZED', 'fresh store boots UNINITIALIZED');
  assert(s0.protection === 'full', 'storage protection is FULL (store outside model roots)');
  assert(typeof s0.storageRoot === 'string' && s0.storageRoot.startsWith(`${storeDir}${path.sep}`), 'store root is inside the isolated temp directory');
  assert(!s0.storageRoot.startsWith(`${fsRoots}${path.sep}`), 'store root is outside model-readable roots');
  assert(!fs.existsSync(VAULT_FILE), 'no vault file exists before initialization');

  assert(safety.isProtectedPath(lpvDir), 'LPV directory is marked protected from model fs access');
  assert(safety.isProtectedPath(VAULT_FILE), 'vault file is marked protected from model fs access');
  assertThrows(() => safety.assertNotProtected(VAULT_FILE), 'model fs assertion refuses the vault file');
  assert(lpv.listEntries().entries.length === 0, 'uninitialized listing has no entries');
  assert(safety.serverPermissions.checkScoped('vault.retrieve').status === 'denied', 'vault.retrieve is denied without an issued capability');

  await lpv.initializeVault();
  const s1 = lpv.getVaultStatus();
  assert(s1.state === 'LOCKED', 'initialized vault starts LOCKED (never auto-unlocked)');
  assert(s1.generation === 1 && s1.entryCount === 0, 'generation 1 and zero entries');
  assert(fs.existsSync(VAULT_FILE) && fs.existsSync(KEY_FILE) && fs.existsSync(ACCOUNT_FILE), 'vault, key blob, and account binding created');
  await assertRejectsKind(() => lpv.initializeVault(), 'double initialization refused', 'invalid_input');

  await assertRejectsKind(
    async () =>
      lpv.addEntry({ categoryKey: 'google', title: 'Locked', password: SYN_PASS }, { kind: 'user-direct' }, 'test'),
    'locked vault refuses writes',
    'vault_locked'
  );
  await assertRejectsKind(() => lpv.requestUiFill('lpe_missing'), 'locked vault refuses fill grant issuance', 'vault_locked');
  await assertRejectsKind(() => lpv.restoreFromBackup(), 'restore refused on non-TAMPERED vault', 'invalid_input');

  const unlocked = await lpv.unlockVault();
  assert(unlocked.unlocked === true && unlocked.alreadyUnlocked === false, 'unlock succeeds on healthy vault');
  assert(lpv.getVaultStatus().state === 'UNLOCKED', 'state is UNLOCKED after unlock');
  assert(!lpv._lpvTestHooks.noKeyMaterialResident(), 'key material is resident only while unlocked');

  const sid = await dpapi.dpapiCurrentSid();
  const acct = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf8')) as { sid?: string };
  assert(acct.sid === sid, '[REAL-MACHINE DPAPI/SID] account binding records the current Windows SID');
}

// ===========================================================================
section('B. Encryption at rest, unique IVs, key zeroing [ISOLATED STORE + REAL DPAPI]');
// ===========================================================================
{
  const entryA = lpv.addEntry(
    {
      categoryKey: 'roblox',
      title: 'Acceptance Entry A',
      username: SYN_USER,
      password: SYN_PASS,
      notes: SYN_NOTE,
      url: 'https://vault-target.example.test/login',
    },
    { kind: 'user-direct' },
    'acceptance'
  );
  const entryB = lpv.addEntry(
    { categoryKey: 'google', title: 'Acceptance Entry B', password: SYN_PASS },
    { kind: 'user-direct' },
    'acceptance'
  );
  assert(entryA.entry.id !== entryB.entry.id, 'two entries receive distinct ids');

  const vaultRaw = fs.readFileSync(VAULT_FILE, 'utf8');
  const keyRaw = fs.readFileSync(KEY_FILE, 'utf8');
  const acctRaw = fs.readFileSync(ACCOUNT_FILE, 'utf8');
  assert(!vaultRaw.includes(SYN_PASS), 'vault.json contains no plaintext password');
  assert(!vaultRaw.includes(SYN_USER), 'vault.json contains no plaintext username');
  assert(!vaultRaw.includes(SYN_NOTE), 'vault.json contains no plaintext notes');
  assert(!keyRaw.includes(SYN_PASS) && !keyRaw.includes(SYN_USER), 'key.blob contains no plaintext secret');
  assert(!acctRaw.includes(SYN_PASS), 'account.json contains no secret');
  const parsedVault = JSON.parse(vaultRaw) as { entries: Array<{ id: string; iv: string; ciphertext: string; tag: string }> };
  const eA = parsedVault.entries.find((e) => e.id === entryA.entry.id);
  const eB = parsedVault.entries.find((e) => e.id === entryB.entry.id);
  assert(!!eA && !!eB && eA.ciphertext.length > 20 && eA.tag.length >= 16 && eA.iv.length >= 12, 'entries hold IV/ciphertext/auth tag');
  assert(eA!.iv !== eB!.iv, 'per-entry IVs are unique');
  assert(eA!.ciphertext !== eB!.ciphertext, 'identical passwords encrypt to different ciphertexts');

  const parsedKey = Buffer.from(keyRaw.trim(), 'base64');
  assert(parsedKey.length > 40, '[REAL-MACHINE DPAPI] key.blob holds a wrapped DPAPI blob');

  lpv.lockVault('acceptance lock');
  assert(lpv._lpvTestHooks.state() === 'LOCKED', 'explicit lock moves vault to LOCKED');
  assert(lpv._lpvTestHooks.noKeyMaterialResident(), 'explicit lock zeroes/drops master and subkeys');
  const lockedList = lpv.listEntries();
  assert(lockedList.verified === false && lockedList.entries.length === 2, 'locked listing is unverified metadata only');

  await lpv.unlockVault();
  assert(lpv.getVaultStatus().entryCount === 2, 're-unlock reads both entries');

  // Create a valid previous-generation backup for recovery tests.
  const genBeforeUpdate = lpv.getVaultStatus().generation ?? 0;
  lpv.updateEntry(entryA.entry.id, { title: 'Acceptance Entry A Updated' }, { kind: 'user-direct' }, 'acceptance');
  assert(fs.existsSync(VAULT_BAK), 'update creates previous-generation backup');
  assert(!fs.readFileSync(VAULT_BAK, 'utf8').includes(SYN_PASS), 'backup ciphertext contains no plaintext password');
  assert(lpv.getVaultStatus().generation === genBeforeUpdate + 1, 'generation advances by one after update');

  const auditRaw = fs.readFileSync(AUDIT_FILE, 'utf8');
  assert(!auditRaw.includes(SYN_PASS) && !auditRaw.includes(SYN_USER) && !auditRaw.includes(SYN_NOTE), 'LPV audit file contains no secret values');
  assert(safety.isProtectedPath(AUDIT_FILE), 'LPV audit file is protected from model fs access');
}

// ===========================================================================
section('C. Access control: approvals, single-use grants, stop invalidation [SIMULATED CORE]');
// ===========================================================================
{
  await assertRejectsKind(
    async () =>
      lpv.addEntry({ categoryKey: 'banking', title: 'Auto Bank', password: SYN_PASS }, { kind: 'policy-auto' }, 'automation'),
    'category A bank entry refuses policy-auto save',
    ['approval_required', 'policy_violation']
  );
  await assertRejectsKind(
    async () =>
      lpv.addEntry({ categoryKey: 'google', title: 'Gmail OTP', password: SYN_PASS }, { kind: 'user-direct' }, 'test'),
    'OTP-labeled entry refused as temporary secret',
    'temporary_secret_refused'
  );

  // Save challenge: token required, draft bound, single-use.
  const ch = lpv.createChallenge('save', { entryDraft: { categoryKey: 'google', title: 'Acceptance Challenged' } }, 'automation');
  const token = tokenFor(ch.challengeId);
  assert(token.length >= 16, 'pending challenge exposes a non-trivial one-time decision token');
  await assertRejectsKind(() => lpv.approveChallenge(ch.challengeId, undefined), 'approval without decision token refused', 'approval_invalid');
  await assertRejectsKind(() => lpv.approveChallenge(ch.challengeId, 'forged-token'), 'approval with forged token refused', 'approval_invalid');
  const approvedSave = await lpv.approveChallenge(ch.challengeId, token);
  assert(approvedSave.approved === true, 'approval with correct token succeeds');
  await assertRejectsKind(
    async () =>
      lpv.addEntry(
        { categoryKey: 'google', title: 'DIFFERENT TITLE', password: SYN_PASS },
        { kind: 'challenge', challengeId: ch.challengeId },
        'automation'
      ),
    'challenge save with mismatched draft title refused',
    'approval_invalid'
  );
  const saved = lpv.addEntry(
    { categoryKey: 'google', title: 'Acceptance Challenged', password: SYN_PASS },
    { kind: 'challenge', challengeId: ch.challengeId },
    'automation'
  );
  assert(saved.entry.title === 'Acceptance Challenged', 'challenge save with matching draft succeeds');
  await assertRejectsKind(
    async () =>
      lpv.addEntry(
        { categoryKey: 'google', title: 'Acceptance Challenged', password: SYN_PASS },
        { kind: 'challenge', challengeId: ch.challengeId },
        'automation'
      ),
    'replayed save challenge refused',
    'approval_invalid'
  );

  // Concurrent approval of one challenge: exactly one may succeed.
  const raceCh = lpv.createChallenge('save', { entryDraft: { categoryKey: 'google', title: 'Concurrent Save' } }, 'automation');
  const raceToken = tokenFor(raceCh.challengeId);
  const race = await Promise.allSettled([
    lpv.approveChallenge(raceCh.challengeId, raceToken),
    lpv.approveChallenge(raceCh.challengeId, raceToken),
  ]);
  const raceFulfilled = race.filter((r) => r.status === 'fulfilled').length;
  const raceRejected = race.filter((r) => r.status === 'rejected').length;
  assert(raceFulfilled === 1 && raceRejected === 1, 'concurrent approvals of one challenge: exactly one succeeds');

  // Fill challenge: blocked by stop, remains pending, then declined.
  const target = lpv.listEntries().entries.find((e) => e.title === 'Acceptance Entry A Updated')!;
  const fillCh = lpv.createChallenge('fill', { entryId: target.id, fields: [{ secret: 'password', match: 'password' }] }, 'automation');
  const fillToken = tokenFor(fillCh.challengeId);
  const staleSave = lpv.createChallenge('save', { entryDraft: { categoryKey: 'google', title: 'Pre-Stop Approved' } }, 'automation');
  await lpv.approveChallenge(staleSave.challengeId, tokenFor(staleSave.challengeId));

  safety.armStop(STOP_CRED, 'lpv-acceptance');
  assert(safety.stopKind() !== 'INACTIVE', 'emergency stop armed (INACTIVE -> active credential)');
  await assertRejectsKind(
    () => lpv.approveChallenge(fillCh.challengeId, fillToken),
    'fill challenge approval refused while stop active',
    'emergency_stop_active'
  );
  await assertRejectsKind(
    async () =>
      lpv.addEntry({ categoryKey: 'google', title: 'Stop Blocked', password: SYN_PASS }, { kind: 'user-direct' }, 'test'),
    'entry mutation refused while stop active',
    'emergency_stop_active'
  );
  await assertRejectsKind(() => lpv.requestUiFill(target.id), 'grant issuance refused while stop active', 'emergency_stop_active');
  safety.recoverStop(STOP_CRED, 'lpv-acceptance');
  assert(safety.stopKind() === 'INACTIVE', 'stop recovered to INACTIVE');
  await assertRejectsKind(
    () => lpv.approveChallenge(fillCh.challengeId, fillToken),
    'pre-stop pending fill challenge invalid after stop + recovery',
    'approval_invalid'
  );
  await assertRejectsKind(
    async () =>
      lpv.addEntry(
        { categoryKey: 'google', title: 'Pre-Stop Approved', password: SYN_PASS },
        { kind: 'challenge', challengeId: staleSave.challengeId },
        'automation'
      ),
    'pre-stop approved save challenge invalid after stop + recovery',
    'approval_invalid'
  );
  const fillCh2 = lpv.createChallenge('fill', { entryId: target.id, fields: [{ secret: 'password', match: 'password' }] }, 'automation');
  const declined = lpv.declineChallenge(fillCh2.challengeId, tokenFor(fillCh2.challengeId));
  assert(declined.declined === true, 'pending fill challenge declined after recovery');

  // Single-use permission + grant expiry + stop-epoch grant invalidation.
  const baseScoped = safety.serverPermissions.countScoped();
  const g1 = lpv.requestUiFill(target.id);
  assert(g1.grantId.startsWith('lpg_') && safety.serverPermissions.countScoped() === baseScoped + 1, 'operator fill grant issues one server-side once capability');
  const once1 = safety.serverPermissions.checkScoped('vault.retrieve');
  const once2 = safety.serverPermissions.checkScoped('vault.retrieve');
  assert(once1.status === 'granted' && once2.status === 'denied', 'server once capability is consumed exactly once');

  const realNow = () => Date.now();
  lpv._lpvTestHooks.setNow(() => realNow() + 61_000);
  await assertRejectsKind(
    () => lpv.fillEntry({ grantId: g1.grantId, fields: [{ secret: 'password', match: 'password' }] }, 'test'),
    'expired LPV fill grant refused before any browser action',
    ['grant_invalid', 'grant_expired']
  );
  lpv._lpvTestHooks.setNow(realNow);

  const g2 = lpv.requestUiFill(target.id);
  const beforeStopScoped = safety.serverPermissions.countScoped();
  safety.armStop(STOP_CRED, 'lpv-acceptance');
  assert(safety.serverPermissions.countScoped() === beforeStopScoped - 1, 'stop activation revokes outstanding temporary server grants');
  safety.recoverStop(STOP_CRED, 'lpv-acceptance');
  await assertRejectsKind(
    () => lpv.fillEntry({ grantId: g2.grantId, fields: [{ secret: 'password', match: 'password' }] }, 'test'),
    'pre-stop fill grant invalid after stop + recovery (epoch binding)',
    'grant_invalid'
  );
}

// ===========================================================================
section('D. Concurrency, auto-lock, emergency-stop core gate [SIMULATED CORE]');
// ===========================================================================
{
  lpv.lockVault('concurrency prep');
  const [u1, u2] = await Promise.all([lpv.unlockVault(), lpv.unlockVault()]);
  assert(u1.unlocked && u2.unlocked, 'concurrent unlock requests both resolve successfully');
  assert(u1.alreadyUnlocked !== u2.alreadyUnlocked, 'concurrent unlock is serialized (one opens, one sees already-unlocked)');
  assert(lpv._lpvTestHooks.state() === 'UNLOCKED', 'vault is unlocked after concurrent unlock');

  // Auto-lock after idle threshold clears key material.
  const t0 = Date.now();
  lpv._lpvTestHooks.setNow(() => t0);
  lpv.lockVault('auto-lock prep');
  await lpv.unlockVault();
  lpv._lpvTestHooks.setNow(() => t0 + 301_000);
  lpv._lpvTestHooks.evaluateAutoLock();
  assert(lpv._lpvTestHooks.state() === 'LOCKED', 'idle vault auto-locks at policy threshold');
  assert(lpv._lpvTestHooks.noKeyMaterialResident(), 'auto-lock zeroes/drops key material');
  lpv._lpvTestHooks.setNow(() => Date.now());
  await lpv.unlockVault();

  safety.armStop(STOP_CRED, 'lpv-acceptance');
  await assertRejectsKind(
    () => lpv.approveChallenge('lpc_x', 'xxx'),
    'core rejects any approval while stop active',
    ['approval_invalid', 'emergency_stop_active']
  );
  safety.recoverStop(STOP_CRED, 'lpv-acceptance');
  const auditSummary = lpv.getHistory(200);
  assert(auditSummary.untrusted === false && auditSummary.entries > 0 && auditSummary.events.length > 0, 'verified audit history is readable');
}

// ===========================================================================
section('E. Corrupted storage, backup recovery, restart, audit tamper [CHILD PROCESSES]');
// ===========================================================================
{
  const childScript = path.join(tmp, 'lpv-accept-child.mts');
  fs.writeFileSync(
    childScript,
    `process.env.KRISHA_FS_ROOTS = process.env.LPV_TEST_FS_ROOTS;
process.env.KRISHA_SANDBOX_DIR = process.env.LPV_TEST_STORE;
process.env.KRISHA_RECOVERY_PIPE_PATH = process.env.LPV_TEST_PIPE;
const lpv = await import(${JSON.stringify(LPV_CORE_TS)});
const mode = process.env.LPV_TEST_MODE;
const fail = (msg) => { console.error('CHILD-FAIL ' + msg); process.exit(1); };
if (mode === 'setup') {
  if (lpv.getVaultStatus().state !== 'UNINITIALIZED') fail('not fresh: ' + lpv.getVaultStatus().state);
  await lpv.initializeVault();
  await lpv.unlockVault();
  lpv.addEntry({ categoryKey: 'roblox', title: 'Original Title', password: process.env.LPV_TEST_PASS }, { kind: 'user-direct' }, 'child');
  lpv.updateEntry(lpv.listEntries().entries[0].id, { title: 'Updated Title' }, { kind: 'user-direct' }, 'child');
  lpv.lockVault('setup done');
  console.log('SETUP-OK');
  process.exit(0);
}
if (mode === 'restart') {
  if (lpv.getVaultStatus().state !== 'LOCKED') fail('boot state=' + lpv.getVaultStatus().state);
  await lpv.unlockVault();
  const listed = lpv.listEntries();
  if (!listed.verified || listed.entries.length !== 1 || listed.entries[0].title !== 'Updated Title') fail('entries=' + JSON.stringify(listed.entries.map((e) => e.title)));
  if (!lpv.verifyLpvAuditChain().ok) fail('audit chain invalid');
  lpv.lockVault('restart done');
  if (!lpv._lpvTestHooks.noKeyMaterialResident()) fail('keys resident after lock');
  console.log('RESTART-OK');
  process.exit(0);
}
if (mode === 'tamper-restore') {
  try { await lpv.unlockVault(); fail('tampered primary unlocked'); } catch (err) {
    if (err.kind !== 'vault_tampered') fail('wrong kind=' + err.kind);
  }
  if (lpv.getVaultStatus().state !== 'TAMPERED') fail('state=' + lpv.getVaultStatus().state);
  if (!lpv._lpvTestHooks.noKeyMaterialResident()) fail('keys resident after tamper');
  const restored = await lpv.restoreFromBackup();
  if (!restored.restored) fail('restore not restored');
  await lpv.unlockVault();
  const listed = lpv.listEntries();
  if (!listed.verified || listed.entries.length !== 1 || listed.entries[0].title !== 'Original Title') fail('restored=' + JSON.stringify(listed.entries.map((e) => e.title)));
  console.log('TAMPER-RESTORE-OK gen=' + lpv.getVaultStatus().generation);
  process.exit(0);
}
if (mode === 'tamper-restore-fail') {
  try { await lpv.unlockVault(); fail('tampered primary unlocked'); } catch (err) {
    if (err.kind !== 'vault_tampered') fail('wrong unlock kind=' + err.kind);
  }
  try { await lpv.restoreFromBackup(); fail('bad backup restored'); } catch (err) {
    if (err.kind !== 'vault_tampered') fail('wrong restore kind=' + err.kind);
  }
  if (lpv.getVaultStatus().state !== 'TAMPERED') fail('state after failed restore=' + lpv.getVaultStatus().state);
  if (!lpv._lpvTestHooks.noKeyMaterialResident()) fail('keys resident after failed restore');
  console.log('TAMPER-RESTORE-FAIL-OK');
  process.exit(0);
}
if (mode === 'boot-restore') {
  if (lpv.getVaultStatus().state !== 'TAMPERED') fail('boot state=' + lpv.getVaultStatus().state);
  const restored = await lpv.restoreFromBackup();
  if (!restored.restored) fail('restore not restored');
  await lpv.unlockVault();
  const listed = lpv.listEntries();
  if (!listed.verified || listed.entries.length !== 1 || listed.entries[0].title !== 'Original Title') fail('restored=' + JSON.stringify(listed.entries.map((e) => e.title)));
  console.log('BOOT-RESTORE-OK');
  process.exit(0);
}
if (mode === 'account-mismatch') {
  try { await lpv.unlockVault(); fail('wrong account unlocked'); } catch (err) {
    if (err.kind !== 'account_mismatch') fail('wrong kind=' + err.kind);
  }
  if (lpv.getVaultStatus().state === 'TAMPERED') fail('account mismatch should not claim tamper');
  if (!lpv._lpvTestHooks.noKeyMaterialResident()) fail('keys resident after mismatch');
  console.log('ACCOUNT-MISMATCH-OK');
  process.exit(0);
}
if (mode === 'boot-status') {
  const st = lpv.getVaultStatus().state;
  if (st !== 'TAMPERED') fail('incomplete store state=' + st);
  console.log('BOOT-TAMPERED-OK');
  process.exit(0);
}
fail('unknown mode');
`
  );

  const runMode = (store: string, mode: string) =>
    runChild(childScript, {
      ...process.env,
      LPV_TEST_FS_ROOTS: fsRoots,
      LPV_TEST_STORE: store,
      LPV_TEST_MODE: mode,
      LPV_TEST_PASS: SYN_PASS,
      LPV_TEST_PIPE: `\\\\.\\pipe\\krisha-lpv-child-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    });

  // E1 — healthy restart, audit chain survives.
  const store2 = path.join(tmp, 'store-restart');
  const setup2 = await runMode(store2, 'setup');
  assert(setup2.code === 0 && setup2.out.includes('SETUP-OK'), `child setup creates vault + backup (${setup2.out.trim().slice(-100)})`);
  const restart = await runMode(store2, 'restart');
  assert(restart.code === 0 && restart.out.includes('RESTART-OK'), `fresh process boots LOCKED, unlocks, verifies MAC+audit (${restart.out.trim().slice(-100)})`);

  // E2 — tampered primary ciphertext/metadata -> TAMPERED, backup restore recovers.
  const vault2 = path.join(store2, 'lpv', 'vault.json');
  const parsed2 = JSON.parse(fs.readFileSync(vault2, 'utf8'));
  parsed2.entries[0].title = 'Tampered Title';
  fs.writeFileSync(vault2, JSON.stringify(parsed2, null, 2));
  const tamperRestore = await runMode(store2, 'tamper-restore');
  assert(tamperRestore.code === 0 && tamperRestore.out.includes('TAMPER-RESTORE-OK'), `tampered vault fails closed, MAC-verified backup restores (${tamperRestore.out.trim().slice(-100)})`);

  // E3 — corrupted backup refuses restore and never auto-resets.
  const store3 = path.join(tmp, 'store-bad-bak');
  const setup3 = await runMode(store3, 'setup');
  assert(setup3.code === 0, 'setup store for bad-backup test');
  const vault3 = path.join(store3, 'lpv', 'vault.json');
  const bak3 = path.join(store3, 'lpv', 'vault.json.bak');
  const p3 = JSON.parse(fs.readFileSync(vault3, 'utf8'));
  p3.entries[0].title = 'Tampered Primary';
  fs.writeFileSync(vault3, JSON.stringify(p3, null, 2));
  const b3 = JSON.parse(fs.readFileSync(bak3, 'utf8'));
  b3.entries[0].title = 'Tampered Backup';
  fs.writeFileSync(bak3, JSON.stringify(b3, null, 2));
  const badBak = await runMode(store3, 'tamper-restore-fail');
  assert(badBak.code === 0 && badBak.out.includes('TAMPER-RESTORE-FAIL-OK'), `corrupted backup refused, vault stays TAMPERED (${badBak.out.trim().slice(-100)})`);

  // E4 — unparseable vault at boot -> TAMPERED; restore still recovers from backup.
  const store4 = path.join(tmp, 'store-boot-bad');
  const setup4 = await runMode(store4, 'setup');
  assert(setup4.code === 0, 'setup store for boot-corruption test');
  fs.writeFileSync(path.join(store4, 'lpv', 'vault.json'), '{ this is not valid json');
  const bootRestore = await runMode(store4, 'boot-restore');
  assert(bootRestore.code === 0 && bootRestore.out.includes('BOOT-RESTORE-OK'), `unparseable vault boots TAMPERED and restores from backup (${bootRestore.out.trim().slice(-100)})`);

  // E5 — account-binding mismatch refuses unlock without claiming tamper.
  const store5 = path.join(tmp, 'store-account');
  const setup5 = await runMode(store5, 'setup');
  assert(setup5.code === 0, 'setup store for account-mismatch test');
  const acct5 = path.join(store5, 'lpv', 'account.json');
  const acctOrig = fs.readFileSync(acct5, 'utf8');
  fs.writeFileSync(acct5, JSON.stringify({ schemaVersion: 1, sid: 'S-1-5-21-0000000000-0000000000-0000000000-9999' }));
  const mismatch = await runMode(store5, 'account-mismatch');
  assert(mismatch.code === 0 && mismatch.out.includes('ACCOUNT-MISMATCH-OK'), `different Windows SID refuses unlock (${mismatch.out.trim().slice(-100)})`);
  fs.writeFileSync(acct5, acctOrig);
  const restoredAcct = await runMode(store5, 'restart');
  assert(restoredAcct.code === 0 && restoredAcct.out.includes('RESTART-OK'), 'restoring correct account binding allows normal unlock');

  // E6 — incomplete store (vault + account, no key) boots TAMPERED.
  const store6 = path.join(tmp, 'store-incomplete');
  fs.mkdirSync(path.join(store6, 'lpv'), { recursive: true });
  fs.writeFileSync(path.join(store6, 'lpv', 'vault.json'), JSON.stringify({ schemaVersion: 1, generation: 1, entries: [], policy: { autoSaveEnabled: false, autoSaveCategories: {}, autoLockMs: 300000 }, updatedAt: Date.now(), mac: '0'.repeat(64) }));
  fs.writeFileSync(path.join(store6, 'lpv', 'account.json'), JSON.stringify({ schemaVersion: 1, sid: 'S-1-5-21-000-000-000-1000' }));
  const incomplete = await runMode(store6, 'boot-status');
  assert(incomplete.code === 0 && incomplete.out.includes('BOOT-TAMPERED-OK'), 'incomplete store boots TAMPERED (never recreated silently)');

  // Audit-chain tamper detection on the main isolated store.
  assert(lpv.verifyLpvAuditChain().ok === true, 'main LPV audit chain verifies before tamper test');
  const auditRaw = fs.readFileSync(AUDIT_FILE, 'utf8');
  const needle = '"kind":"lpv_unlock"';
  assert(auditRaw.includes(needle), 'audit file contains lpv_unlock records to tamper');
  fs.writeFileSync(AUDIT_FILE, auditRaw.replace(needle, '"kind":"lpv_unlock_tampered"'));
  const tamperedChain = lpv.verifyLpvAuditChain();
  assert(tamperedChain.ok === false && tamperedChain.firstBrokenLine !== null, `audit-chain tamper detected (${tamperedChain.reason ?? 'no reason'})`);
  fs.writeFileSync(AUDIT_FILE, auditRaw);
  assert(lpv.verifyLpvAuditChain().ok === true, 'restored audit file verifies clean again');
}

// ===========================================================================
section('F. Live server route enforcement [LOCAL ISOLATED PROCESS]');
// ===========================================================================
{
  const started = await startLiveServer({ prefix: 'lpv-accept-e5-' });
  if (started.status !== 'ok') {
    assert(false, `live server failed to start: ${started.status} ${started.reason}`);
  } else {
    const { baseUrl, stop } = started.server;
    try {
      const post = async (route: string, body: unknown) => {
        const res = await fetch(`${baseUrl}${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: res.status, data: (await res.json()) as any };
      };
      const status0 = await (await fetch(`${baseUrl}/api/vault/status`)).json() as any;
      assert(status0?.success === true && status0?.result?.state === 'UNINITIALIZED', 'live: vault status is ungated metadata and UNINITIALIZED');

      const init = await post('/api/vault/init', {});
      assert(init.data?.success === true && init.data?.result?.created === true, 'live: vault init succeeds on isolated store');
      const unlock = await post('/api/vault/unlock', {});
      assert(unlock.data?.success === true && unlock.data?.result?.unlocked === true, 'live: vault unlock succeeds');

      const otpSave = await post('/api/vault/entry', {
        categoryKey: 'google',
        title: 'Gmail OTP',
        password: SYN_PASS,
        requester: 'acceptance',
      });
      assert(otpSave.data?.success === false && otpSave.data?.errorKind === 'temporary_secret_refused', 'live: temporary-secret label save refused');

      const save = await post('/api/vault/entry', {
        categoryKey: 'google',
        title: 'Live Acceptance Entry',
        username: SYN_USER,
        password: SYN_PASS,
        url: 'https://accounts.example.test/login',
        requester: 'acceptance',
      });
      assert(save.data?.success === true && typeof save.data?.result?.entry?.id === 'string', 'live: operator-direct entry save succeeds');
      assert(!JSON.stringify(save.data).includes(SYN_PASS) && !JSON.stringify(save.data).includes(SYN_USER), 'live: save response leaks no secret value');

      const entries = await (await fetch(`${baseUrl}/api/vault/entries`)).json() as any;
      assert(entries?.success === true && entries?.result?.entries?.length === 1, 'live: entries listing returns metadata');
      assert(!JSON.stringify(entries).includes(SYN_PASS) && !JSON.stringify(entries).includes(SYN_USER), 'live: entries listing leaks no secret value');

      // vault.retrieve is not granted by default -> fill route denied by permission gate.
      const fillDenied = await post('/api/vault/fill', { grantId: 'lpg_fake', fields: [{ secret: 'password', match: 'password' }] });
      assert(fillDenied.status === 403 && String(fillDenied.data?.error ?? '').includes('vault.retrieve'), 'live: fill route denied without vault.retrieve permission');

      // Operator UI fill request issues a one-time capability, not a fill value.
      const reqFill = await post('/api/vault/fill/request', { entryId: save.data.result.entry.id });
      assert(reqFill.data?.success === true && String(reqFill.data?.result?.grantId ?? '').startsWith('lpg_'), 'live: fill/request issues bound grant metadata');

      // Emergency stop blocks vault mutations/unlock/fill at route layer.
      const stopAct = await post('/api/safety/stop/activate', { reason: 'lpv acceptance stop' });
      assert(stopAct.data?.success !== false, 'live: emergency stop activated');
      const lockedMutation = await post('/api/vault/entry', {
        categoryKey: 'google',
        title: 'Blocked After Stop',
        password: SYN_PASS,
      });
      assert(lockedMutation.status === 423, 'live: vault entry mutation -> HTTP 423 during stop');
      const lockedUnlock = await post('/api/vault/unlock', {});
      assert(lockedUnlock.status === 423, 'live: vault unlock -> HTTP 423 during stop');
      const lockedFill = await post('/api/vault/fill', { grantId: 'lpg_any', fields: [{ secret: 'password', match: 'password' }] });
      assert(lockedFill.status === 423, 'live: vault fill -> HTTP 423 during stop');
      const statusStopped = await fetch(`${baseUrl}/api/vault/status`);
      assert(statusStopped.status === 200, 'live: state-only status remains available during stop');

      // Verify the live server's LPV audit file exists and carries no secret.
      const liveLpvAudit = path.join(started.server.storeDir, 'lpv', 'audit', 'lpv-audit.jsonl');
      const liveRaw = fs.existsSync(liveLpvAudit) ? fs.readFileSync(liveLpvAudit, 'utf8') : '';
      assert(liveRaw.includes('"lpv_created"') && liveRaw.includes('"lpv_save"') && liveRaw.includes('"lpv_grant_issued"'), 'live: LPV audit records creation, save, and grant issuance');
      assert(!liveRaw.includes(SYN_PASS), 'live: live LPV audit contains no synthetic password');
    } finally {
      await stop();
    }
  }
}

// Cleanup: browser should not be launched by this suite; stop defensively.
try {
  const cdp = await import('../browserCdp');
  await cdp.browserStop();
} catch {
  /* no browser launched */
}
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* temp cleanup best effort */
}

console.log(`\n=== LPV SECURITY ACCEPTANCE: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(` - ${f}`);
  process.exit(1);
}
process.exit(0);
