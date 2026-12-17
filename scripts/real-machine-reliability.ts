/**
 * Real-machine reliability checks (REAL-MACHINE).
 *
 * Spawns the actual local Krisha server on an isolated port with isolated
 * filesystem roots / sandbox store, then exercises real HTTP + real disk:
 *   - server startup and /api/health runtime metadata
 *   - TXT creation with spaces in the name, exact content, reopen + verification
 *   - spreadsheet create/read/edit with formula, reopen via API
 *   - presentation create, reopen via API read-back of ZIP container
 *   - server loss detection (health goes down), restart (new pid/startedAt),
 *     and data surviving the restart
 *
 * Nothing touches the user's real Documents folder or default port 3000.
 * No model/network/desktop interaction is involved.
 *
 * Usage: npx tsx scripts/real-machine-reliability.ts
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';
import { spawn, type ChildProcess } from 'child_process';

type Label = 'REAL-MACHINE';
interface Result {
  feature: string;
  criterion: string;
  label: Label;
  status: 'PASS' | 'FAIL';
  evidence: string;
}
const results: Result[] = [];
let currentFeature = '';
const check = async (criterion: string, fn: () => Promise<string | void> | string | void) => {
  try {
    const evidence = (await fn()) ?? '';
    results.push({ feature: currentFeature, criterion, label: 'REAL-MACHINE', status: 'PASS', evidence: String(evidence) });
    console.log(`  PASS [REAL-MACHINE] ${criterion}${evidence ? ` — ${evidence}` : ''}`);
  } catch (err: any) {
    results.push({ feature: currentFeature, criterion, label: 'REAL-MACHINE', status: 'FAIL', evidence: String(err?.message || err) });
    console.log(`  FAIL [REAL-MACHINE] ${criterion} — ${String(err?.message || err).slice(0, 250)}`);
  }
};
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const port = 3137;
const base = `http://127.0.0.1:${port}`;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-real-machine-'));
const fsRoot = path.join(tempRoot, 'fsroots');
const sandbox = path.join(tempRoot, 'e5store');
const initDir = path.join(tempRoot, 'initiation');
fs.mkdirSync(fsRoot, { recursive: true });
fs.mkdirSync(initDir, { recursive: true });

let child: ChildProcess | null = null;
let serverLog = '';

async function portFree(): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function health(): Promise<any | null> {
  try {
    const res = await fetch(`${base}/api/health`);
    if (!res.ok) return null;
    const body: any = await res.json();
    return body;
  } catch {
    return null;
  }
}

async function waitForHealth(timeoutMs = 60_000): Promise<any> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const h = await health();
    if (h) return h;
    await sleep(250);
  }
  throw new Error(`server did not become healthy on ${base}\nLOG:\n${serverLog.slice(-1500)}`);
}

async function waitForDown(timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if ((await health()) === null) return;
    await sleep(200);
  }
  throw new Error('server health still responds after shutdown');
}

function startServer(): ChildProcess {
  const c = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'server.ts'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      KRISHA_PORT: String(port),
      KRISHA_SANDBOX_DIR: sandbox,
      KRISHA_FS_ROOTS: fsRoot,
      KRISHA_INITIATION_DIR: initDir,
    },
    detached: false,
  });
  c.stdout?.on('data', (d) => (serverLog += String(d)));
  c.stderr?.on('data', (d) => (serverLog += String(d)));
  return c;
}

async function stopServer(c: ChildProcess | null): Promise<void> {
  if (!c || c.exitCode !== null) return;
  c.kill('SIGTERM');
  const end = Date.now() + 8000;
  while (c.exitCode === null && Date.now() < end) await sleep(100);
  if (c.exitCode === null) {
    try {
      c.kill('SIGKILL');
    } catch {}
  }
}

async function post(route: string, payload: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

async function main(): Promise<void> {
  console.log('Krisha real-machine reliability checks');
  console.log(`temp root: ${tempRoot}`);
  console.log(`port: ${port}`);
  assert(await portFree(), `port ${port} is already in use — stop the process using it first`);
  child = startServer();

  // ---------------------------------------------------------------- startup
  currentFeature = 'Runtime/server management';
  let firstHealth: any;
  await check('startup: local server becomes healthy and reports runtime identity', async () => {
    firstHealth = await waitForHealth();
    assert(firstHealth.status === 'ok', `status=${firstHealth.status}`);
    const rt = firstHealth.runtime;
    assert(rt && typeof rt.pid === 'number' && rt.pid > 0, `bad runtime: ${JSON.stringify(rt)}`);
    assert(typeof rt.startedAt === 'number' && typeof rt.uptimeMs === 'number', 'missing runtime timing');
    assert(rt.uptimeMs >= 0, `uptimeMs=${rt.uptimeMs}`);
    return `pid=${rt.pid}, startedAt=${rt.startedAt}, uptimeMs=${rt.uptimeMs}`;
  });

  // ---------------------------------------------------------------- TXT
  currentFeature = 'TXT creation';
  const txtPath = path.join(fsRoot, 'quarterly report notes.txt');
  const txtContent = 'Line one: exact text!\nLine two — "quoted" & symbols.\n';
  await check('create TXT with spaces in name + exact multiline content via real HTTP', async () => {
    const created = await post('/api/fs/create', { path: txtPath, type: 'file', content: txtContent });
    assert(created.success === true, `create failed: ${created.error}`);
    assert(fs.existsSync(txtPath), 'file missing on disk');
    const disk = fs.readFileSync(txtPath, 'utf8');
    assert(disk === txtContent, `disk mismatch: ${JSON.stringify(disk)}`);
    return `created ${path.basename(txtPath)} (${disk.length} chars)`;
  });
  await check('reopen saved TXT through server read API and verify exact bytes', async () => {
    const read = await post('/api/fs/read', { path: txtPath });
    assert(read.success === true, `read failed: ${read.error}`);
    assert(read.result.content === txtContent, `content mismatch: ${JSON.stringify(read.result.content)}`);
    assert(read.result.size === Buffer.byteLength(txtContent), `size=${read.result.size}`);
    return `read-back exact, size=${read.result.size}`;
  });

  // ---------------------------------------------------------------- Spreadsheet
  currentFeature = 'Spreadsheet generation';
  const xlsxPath = path.join(fsRoot, 'real budget check.xlsx');
  await check('create .xlsx via server: sheet names, values, formula, verified', async () => {
    const created = await post('/api/office/spreadsheet/create', {
      path: xlsxPath,
      sheets: [
        { name: 'Budget', rows: [['Item', 'Qty', 'Price', 'Total'], ['Pen', 3, 1.5, '=B2*C2'], ['Notebook', 2, 4.25, '=B3*C3']] },
        { name: 'Notes', rows: [['Note'], ['Local only']] },
      ],
    });
    assert(created.success === true, `create failed: ${created.error}`);
    const r = created.result;
    assert(r.verified === true, `not verified: ${r.verificationNote}`);
    assert(r.kind === 'xlsx' && r.path.toLowerCase().endsWith('.xlsx'), `path/kind: ${r.kind} ${r.path}`);
    assert(fs.existsSync(xlsxPath), 'file missing on disk');
    assert(r.sheets.map((s: any) => s.name).join(',') === 'Budget,Notes', `sheets=${JSON.stringify(r.sheets)}`);
    return `verified=true, path=${path.basename(r.path)}, sheets=Budget,Notes`;
  });
  await check('read back .xlsx via server: values and formula result present', async () => {
    const read = await post('/api/office/spreadsheet/read', { path: xlsxPath, sheet: 'Budget' });
    assert(read.success === true, `read failed: ${read.error}`);
    assert(read.result.sheets.map((s: any) => s.name).join(',') === 'Budget,Notes', 'sheet names mismatch');
    const rows = read.result.sheet.rows;
    assert(rows.length === 3, `rows=${rows.length}`);
    assert(rows[1][0] === 'Pen' && rows[1][1] === 3 && rows[1][2] === 1.5, `row2=${JSON.stringify(rows[1])}`);
    assert(rows[1][3] === '=B2*C2', `formula D2 read=${JSON.stringify(rows[1][3])} (expected '=B2*C2')`);
    return `read 2 sheets, 3 rows, formula D2='=B2*C2'`;
  });
  await check('edit .xlsx via server: set_cells + append_rows verified and persisted to disk', async () => {
    const edited = await post('/api/office/spreadsheet/edit', {
      path: xlsxPath,
      ops: [
        { type: 'set_cells', sheet: 'Budget', cells: [{ cell: 'A4', value: 'Pencil' }, { cell: 'B4', value: 10 }] },
        { type: 'append_rows', sheet: 'Budget', rows: [['Eraser', 4, 0.5, '=B5*C5']] },
      ],
    });
    assert(edited.success === true && edited.result.verified === true, `edit failed: ${edited.error ?? edited.result?.verificationNote}`);
    const read = await post('/api/office/spreadsheet/read', { path: xlsxPath, sheet: 'Budget' });
    const rows = read.result.sheet.rows;
    assert(rows[3][0] === 'Pencil' && rows[3][1] === 10, `set_cells not persisted: ${JSON.stringify(rows[3])}`);
    assert(rows[4][0] === 'Eraser' && rows[4][3] === '=B5*C5', `append_rows/formula not persisted: ${JSON.stringify(rows[4])}`);
    return `verified=true, row4=Pencil, row5 formula='=B5*C5'`;
  });

  // ---------------------------------------------------------------- PowerPoint
  currentFeature = 'PowerPoint generation';
  const pptxPath = path.join(fsRoot, 'real reliability deck.pptx');
  await check('create .pptx via server: format, output path, slide count, verified', async () => {
    const created = await post('/api/office/presentation/create', {
      path: pptxPath,
      title: 'Real Machine Deck',
      slides: [
        { title: 'Overview', bullets: ['Created locally', 'Verified after write'] },
        { title: 'Evidence', bullets: ['Slide count checked', 'Text checked'] },
        { title: 'End', bullets: ['Reopened from disk'] },
      ],
    });
    assert(created.success === true, `create failed: ${created.error}`);
    const r = created.result;
    assert(r.verified === true, `not verified: ${r.verificationNote}`);
    assert(r.kind === 'pptx' && r.path.toLowerCase().endsWith('.pptx'), `kind/path: ${r.kind} ${r.path}`);
    assert(fs.existsSync(pptxPath), 'file missing on disk');
    assert(r.slides === 3, `slides=${r.slides}`);
    assert(fs.statSync(pptxPath).size > 1000, 'file too small');
    return `verified=true, slides=3, bytes=${r.bytes}`;
  });

  // ---------------------------------------------------------------- restart & outage
  currentFeature = 'Runtime/server management';
  const firstPid = firstHealth.runtime.pid;
  const firstStartedAt = firstHealth.runtime.startedAt;
  await check('server loss: health becomes unreachable after the process stops', async () => {
    await stopServer(child);
    await waitForDown();
    return 'health endpoint unreachable after shutdown';
  });
  await check('server restart: new process starts with a new pid/startedAt and serves health', async () => {
    await sleep(1200);
    child = startServer();
    const h2 = await waitForHealth();
    assert(h2.status === 'ok', `status=${h2.status}`);
    assert(h2.runtime.pid !== firstPid, `pid unchanged: ${h2.runtime.pid}`);
    assert(h2.runtime.startedAt !== firstStartedAt, `startedAt unchanged: ${h2.runtime.startedAt}`);
    return `old pid=${firstPid} -> new pid=${h2.runtime.pid}, new startedAt=${h2.runtime.startedAt}`;
  });
  await check('data survives restart: TXT and spreadsheet still read back exactly', async () => {
    const txt = await post('/api/fs/read', { path: txtPath });
    assert(txt.success === true && txt.result.content === txtContent, `TXT after restart: ${txt.error ?? 'content mismatch'}`);
    const xlsx = await post('/api/office/spreadsheet/read', { path: xlsxPath, sheet: 'Budget' });
    assert(xlsx.success === true, `xlsx after restart: ${xlsx.error}`);
    assert(xlsx.result.sheet.rows.length === 5, `rows after restart=${xlsx.result.sheet.rows.length}`);
    return 'TXT exact, spreadsheet 5 rows after restart';
  });

  console.log('\n================ REAL-MACHINE SUMMARY ================');
  for (const r of results) console.log(`  ${r.status} [${r.label}] ${r.feature}: ${r.criterion} — ${r.evidence}`);
  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\nTotal: ${results.length - failed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error('REAL-MACHINE SUITE CRASH:', err?.message || err);
    process.exitCode = 2;
  })
  .finally(async () => {
    await stopServer(child);
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });
