/**
 * The shipped UI Automation script (STAGE 2) — standalone, needs Windows PowerShell 5.1.
 * ---------------------------------------------------------------------------
 * Runs the REAL one-line functions of src/agent/computerUseGoal/uia-snapshot.ps1
 * — extracted from the file, not copied — through the SAME mechanism the
 * server uses (a persistent `powershell -NoProfile -NonInteractive -Command -`
 * worker that executes stdin line by line), against FAKE UI Automation
 * elements: a small C# class compiled into the worker session, so that a
 * failing property read is a real exception, exactly as a stale UI Automation
 * element raises one (a throwing PowerShell ScriptProperty is swallowed).
 *
 * It covers what the synthetic client suite cannot: the PowerShell semantics
 * of the shipped code — pattern availability, bounded reads, surrogate-safe
 * truncation, empty vs unavailable vs withheld vs skipped vs failed, passwords
 * and read-only documents never being read, the read budget, the element cap
 * and the time budget of the tree walk, and the line-based constraints that
 * keep the script runnable inside the shared worker.
 *
 * It does NOT touch the real desktop: the foreground-window P/Invoke and the
 * real AutomationElement tree are replaced by fakes. Those parts are verified
 * only by a live run (see KRISHA_STAGE2_IMPLEMENTATION_REPORT.md).
 *
 * Run: npx --no-install tsx scripts/test-uia-snapshot-script.ts
 * (deliberately NOT part of `npm run test:repairs`: it needs PowerShell.)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const SCRIPT = path.join(process.cwd(), 'src', 'agent', 'computerUseGoal', 'uia-snapshot.ps1');

let passed = 0;
let failed = 0;
const t = async (name: string, fn: () => Promise<void> | void) => {
  try {
    await fn();
    passed++;
    console.log('  ok  ', name);
  } catch (e: any) {
    failed++;
    console.log('  FAIL', name, '\n      ', e.message);
    process.exitCode = 1;
  }
};

/* ------------------------- what the test runs ---------------------------- */
const raw = fs.readFileSync(SCRIPT);
const text = raw.toString('utf8');
const lines = text.split(/\r?\n/);
const codeLines = lines.filter((l) => l.trim() && !l.trim().startsWith('#'));
/** Strings removed, so braces inside literals (the C# type definition) do not count. */
const strippedOfStrings = (line: string) => line.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
const pick = (prefix: string): string => {
  const hit = lines.find((l) => l.startsWith(prefix));
  assert.ok(hit, `uia-snapshot.ps1 no longer has a line starting with "${prefix}"`);
  return hit;
};

console.log('--- structure: runnable inside the shared line-based worker (static) ---');
await t('no BOM: the first byte of every line must be the line\u2019s own', async () => {
  assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false);
});
await t('every statement is complete on ONE line (braces balanced per line, strings aside)', async () => {
  const unbalanced: string[] = [];
  for (const line of codeLines) {
    const s = strippedOfStrings(line);
    if ((s.match(/\{/g) ?? []).length !== (s.match(/\}/g) ?? []).length) unbalanced.push(line.slice(0, 80));
    if (/\bparam\s*\(/i.test(s)) unbalanced.push(`param(): ${line.slice(0, 60)}`);
  }
  assert.deepEqual(unbalanced, []);
  assert.ok(codeLines.filter((l) => l.startsWith('function ')).length >= 8, 'the helper functions were not all found');
});
await t('the script never ends the shared worker session, takes no parameters and performs no input or file side effect', async () => {
  for (const line of codeLines) {
    const s = strippedOfStrings(line);
    assert.ok(!/(?:^|[\s;{}(|])exit\b/i.test(s), `ends the session: ${line.slice(0, 80)}`);
    assert.ok(!/^\s*param\b/i.test(s), 'takes parameters');
    assert.ok(
      !/\b(SendKeys|SendInput|keybd_event|mouse_event|SetCursorPos|Start-Process|Invoke-Item|Set-Content|Out-File|Remove-Item|Move-Item|Copy-Item|Rename-Item|New-Item|WriteAllText)\b/.test(s),
      `side effect: ${line.slice(0, 80)}`
    );
  }
});
await t('code lines are plain ASCII: the worker decodes its stdin in the OEM code page (IBM437 here), so a curly quote in a literal would arrive corrupted', async () => {
  const odd = codeLines.filter((l) => /[^\x00-\x7f]/.test(l));
  assert.deepEqual(odd.map((l) => l.slice(0, 60)), []);
});
await t('bounded by design: element cap, per-control text cap, read budget, time budget — and never an unbounded GetText', async () => {
  const constants = ['$MaxElements = ', '$MaxTextChars = ', '$MaxTextControls = ', '$BudgetMs = '].map(pick).join('\n');
  assert.match(constants, /\$MaxElements = 300/);
  assert.match(constants, /\$MaxTextChars = 2000/);
  assert.match(constants, /\$MaxTextControls = 8/);
  assert.match(constants, /\$BudgetMs = 8000/);
  const all = codeLines.filter((l) => l.startsWith('function ')).join('\n');
  const read = all.split('\n').find((f) => f.startsWith('function Read-KrishaTextPattern'))!;
  assert.match(read, /GetText\(\$MaxTextChars \+ 1\)/, 'the read asks for one character MORE than the cap, so "there was more" is detectable');
  assert.ok(!/GetText\(\s*-1\s*\)/.test(all), 'GetText(-1) would collect a whole document');
  assert.match(all, /TryGetCurrentPattern/, 'pattern availability is probed without throwing');
  assert.match(all, /\.IsPassword/, 'password fields are recognised before anything is read');
  // The identifier is IsReadOnlyAttribute. ReadOnlyAttribute does NOT exist — and a missing static
  // member is silently $null in PowerShell, so a misspelling here would skip every Document.
  assert.match(all, /\[System\.Windows\.Automation\.TextPattern\]::IsReadOnlyAttribute/);
  assert.ok(!/\]::ReadOnlyAttribute\b/.test(all), 'ReadOnlyAttribute is not a member of TextPattern');
  assert.match(all, /'read-only-status-unknown'/);
  assert.match(all, /'text-read-budget'/);
  assert.match(all, /ConvertTo-Json -Depth 8 -Compress/);
  assert.match(pick('if ($null -ne $root) { $sw = '), /\$elements\.Count -ge \$MaxElements -or \$sw\.ElapsedMilliseconds -gt \$BudgetMs/, 'the tree walk stops at the element cap or the time budget');
});

if (process.platform !== 'win32') {
  console.log('\nNOT RUN: the behaviour part of this test needs Windows PowerShell (win32). The shipped script was not exercised.');
  process.exit(2);
}

/* ------------------------- the shipped lines it exercises ----------------- */
const encoding = [pick('$script:Utf8NoBom = '), pick('$OutputEncoding = '), pick('[Console]::OutputEncoding = ')];
const constants = ['$MaxElements = ', '$MaxTextChars = ', '$MaxTextControls = ', '$BudgetMs = '].map(pick);
const errorAction = pick("$ErrorActionPreference = 'Stop'");
const assemblies = [pick('Add-Type -AssemblyName UIAutomationClient'), pick('Add-Type -AssemblyName UIAutomationTypes')];
const functions = codeLines.filter((l) => l.startsWith('function '));
const sbLine = pick('$sb = New-Object System.Text.StringBuilder');
/** Variable initialisation before the tree walk (including `$root = $null`). */
const walkInit = codeLines.filter((l) => ['$elements = New-Object', '$uiaError = ', '$total = ', '$truncated = ', '$elapsedMs = ', '$textReads = ', '$root = '].some((p) => l.startsWith(p)));
const walk = pick('if ($null -ne $root) { $sw = ');
const output = pick('ConvertTo-SafeJson @{ title = ');
assert.equal(walkInit.length, 7, 'the walk initialisation lines were not all found');

/* ------------------------- a worker like the server's -------------------- */
type Reply = Record<string, any>;
class Worker {
  seq = 0;
  buffer = '';
  stderr = '';
  rawLines: string[] = [];
  private proc: ChildProcess;
  private pending: { marker: string; resolve: (out: string) => void; reject: (e: Error) => void } | null = null;
  constructor() {
    this.proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc.stdout!.setEncoding('utf8');
    this.proc.stderr!.setEncoding('utf8');
    this.proc.stdout!.on('data', (chunk: string) => {
      this.buffer += chunk;
      if (!this.pending) return;
      const idx = this.buffer.indexOf(this.pending.marker);
      if (idx < 0) return;
      const out = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + this.pending.marker.length);
      const p = this.pending;
      this.pending = null;
      p.resolve(out);
    });
    this.proc.stderr!.on('data', (d: string) => {
      this.stderr += d;
    });
    this.proc.on('error', (err) => {
      this.pending?.reject(err as Error);
      this.pending = null;
    });
    this.proc.on('exit', () => {
      this.pending?.reject(new Error(`the test worker exited. stderr: ${this.stderr.slice(0, 400)}`));
      this.pending = null;
    });
  }
  /** Feed lines exactly as the server's worker does, then wait for the completion marker. */
  run(scriptLines: string[], timeoutMs = 120_000): Promise<string> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error(`the test worker did not answer in ${timeoutMs} ms. stderr: ${this.stderr.slice(0, 600)}`));
      }, timeoutMs);
      this.pending = { marker: `KRISHATEST ${id}`, resolve: (out) => { clearTimeout(timer); resolve(out); }, reject: (e) => { clearTimeout(timer); reject(e); } };
      this.proc.stdin!.write(`${scriptLines.join('\n')}\nWrite-Output "KRISHATEST ${id}"\n`);
    });
  }
  kill(): void {
    this.proc.kill();
  }
}

/**
 * The fake UI Automation element. One line (the worker runs stdin line by
 * line); plain ASCII (the worker decodes stdin as OEM); no single quotes.
 */
const FAKE_CSHARP =
  'using System; namespace KT { ' +
  'public class FakeRect { public double X; public double Y; public double Width; public double Height; public bool IsEmpty; } ' +
  'public class FakeType { public string ProgrammaticName = ""; } ' +
  'public class FakeValueCurrent { public string Stored = ""; public int Reads; public bool Throw; public bool readOnlyFlag; public bool ReadOnlyThrow; public string Value { get { Reads++; if (Throw) throw new InvalidOperationException("E_FAIL from Value"); return Stored; } } public bool IsReadOnly { get { if (ReadOnlyThrow) throw new InvalidOperationException("E_FAIL from IsReadOnly"); return readOnlyFlag; } } } ' +
  'public class FakeValue { public FakeValueCurrent Current = new FakeValueCurrent(); } ' +
  'public class FakeRange { public string Text = ""; public object Ro; public bool ThrowOnGetText; public bool NullText; public System.Collections.ArrayList Calls = new System.Collections.ArrayList(); public System.Collections.ArrayList AttrCalls = new System.Collections.ArrayList(); public string GetText(int n) { Calls.Add(n); if (ThrowOnGetText) throw new InvalidOperationException("E_FAIL from GetText"); if (NullText) return null; if (n < 0 || n > Text.Length) return Text; return Text.Substring(0, n); } public object GetAttributeValue(object a) { AttrCalls.Add(a); return Ro; } } ' +
  'public class FakeText { public FakeRange DocumentRange = new FakeRange(); } ' +
  'public class FakeCurrent { public string AutomationId = ""; public string Name = ""; public string TypeName = ""; public bool TypeThrow; public bool BoundsThrow; public FakeRect Rect; public bool offscreenFlag; public bool enabledFlag = true; public bool passwordFlag; public bool PasswordThrow; public bool StateThrow; public FakeType ControlType { get { if (TypeThrow) throw new InvalidOperationException("no type"); return new FakeType { ProgrammaticName = TypeName }; } } public FakeRect BoundingRectangle { get { if (BoundsThrow) throw new InvalidOperationException("element not available"); return Rect; } } public bool IsPassword { get { if (PasswordThrow) throw new InvalidOperationException("no password flag"); return passwordFlag; } } public bool IsOffscreen { get { if (StateThrow) throw new InvalidOperationException("no state"); return offscreenFlag; } } public bool IsEnabled { get { if (StateThrow) throw new InvalidOperationException("no state"); return enabledFlag; } } } ' +
  'public class FakeElement { public FakeCurrent cur = new FakeCurrent(); public int DelayMs; public bool CurrentThrow; public object VP; public object TP; public string ProbeFault = ""; public FakeCurrent Current { get { if (CurrentThrow) throw new InvalidOperationException("element is gone"); if (DelayMs > 0) System.Threading.Thread.Sleep(DelayMs); return cur; } } public bool TryGetCurrentPattern(object pattern, ref object p) { if (pattern == null) return false; if (pattern.Equals(System.Windows.Automation.ValuePattern.Pattern)) { if (ProbeFault == "value") throw new InvalidOperationException("probe failed"); if (VP == null) return false; p = VP; return true; } if (pattern.Equals(System.Windows.Automation.TextPattern.Pattern)) { if (ProbeFault == "text") throw new InvalidOperationException("probe failed"); if (TP == null) return false; p = TP; return true; } return false; } } }';
const FAKES = [
  `Add-Type -TypeDefinition '${FAKE_CSHARP}' -ReferencedAssemblies ([System.Windows.Automation.ValuePattern].Assembly.Location), ([System.Windows.Automation.TreeScope].Assembly.Location)`,
  "function New-FakeRect($x, $y, $w, $h, $empty) { $r = New-Object KT.FakeRect; $r.X = [double]$x; $r.Y = [double]$y; $r.Width = [double]$w; $r.Height = [double]$h; $r.IsEmpty = [bool]$empty; return $r }",
  "function New-FakeValue($value, $readOnly, $throw, $roThrow = $false) { $v = New-Object KT.FakeValue; $v.Current.Stored = [string]$value; $v.Current.readOnlyFlag = [bool]$readOnly; $v.Current.Throw = [bool]$throw; $v.Current.ReadOnlyThrow = [bool]$roThrow; return $v }",
  "function New-FakeText($text, $ro, $throw) { $t = New-Object KT.FakeText; $t.DocumentRange.Text = [string]$text; $t.DocumentRange.Ro = $ro; $t.DocumentRange.ThrowOnGetText = [bool]$throw; return $t }",
  "function New-FakeEl($id, $name, $typeName, $vp, $tp, $pw, $rect, $fault, $probeFault) { $e = New-Object KT.FakeElement; $c = $e.cur; $c.AutomationId = [string]$id; $c.Name = [string]$name; $c.TypeName = [string]$typeName; $c.passwordFlag = [bool]$pw; $c.Rect = $rect; $c.TypeThrow = ($fault -eq 'type'); $c.BoundsThrow = ($fault -eq 'bounds'); $c.PasswordThrow = ($fault -eq 'password'); $c.StateThrow = ($fault -eq 'state'); $e.CurrentThrow = ($fault -eq 'current'); $e.VP = $vp; $e.TP = $tp; $e.ProbeFault = [string]$probeFault; return $e }",
  "function New-FakeSlowEl($id) { $e = New-Object KT.FakeElement; $e.cur.AutomationId = [string]$id; $e.cur.Name = 'slow'; $e.cur.TypeName = 'ControlType.Button'; $e.cur.Rect = (New-FakeRect 1 1 5 5 $false); $e.DelayMs = 25; return $e }",
];
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const emit = (tag: string, expression: string) => `ConvertTo-SafeJson @{ tag = ${q(tag)}; result = ${expression} }`;
/** A fake window root: its FindAll returns whatever `$script:many` holds. */
const FAKE_ROOT = '$root = [pscustomobject]@{}; $root | Add-Member -MemberType ScriptMethod -Name FindAll -Value { param($scope, $cond) return $script:many }';

const worker = new Worker();
const tagged = new Map<string, any>();
const untagged: Reply[] = [];
const feed = async (scriptLines: string[]) => {
  const out = await worker.run(scriptLines);
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let parsed: Reply;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue; // not JSON: not one of ours
    }
    if (typeof parsed.tag === 'string') tagged.set(parsed.tag, parsed.result);
    else {
      untagged.push(parsed);
      worker.rawLines.push(trimmed);
    }
  }
};
const r = (tag: string): any => {
  assert.ok(tagged.has(tag), `no result tagged ${tag}. stderr: ${worker.stderr.slice(0, 400)}`);
  return tagged.get(tag);
};
/** `Get-KrishaElement <fake element> <allow>` */
const element = (args: string, allow = '$true') => `(Get-KrishaElement (New-FakeEl ${args}) ${allow})`;
const EDIT = "'ControlType.Edit'";
const DOC = "'ControlType.Document'";
const BTN = "'ControlType.Button'";
const RECT = '(New-FakeRect 8.4 40.6 1000.2 599.7 $false)';

try {
  // The session: the shipped encoding prelude, constants, assemblies and
  // functions first (the lines the server feeds), then the fakes.
  await feed([...encoding, ...constants, errorAction, ...assemblies, ...functions, ...FAKES]);
  await t('the worker session is up: the shipped functions are defined and ConvertTo-SafeJson answers in UTF-8', async () => {
    // The quotes are built from their code points: the worker reads stdin as OEM, output is the script\u2019s own UTF-8.
    await feed([emit('hello', "(ConvertTo-SafeJson @{ a = 1; b = ([string][char]0x201C + 'x' + [char]0x201D) })")]);
    assert.equal(r('hello'), '{"a":1,"b":"\u201cx\u201d"}');
  });
  await t('every System.Windows.Automation member the script names really exists (a misspelled identifier is silently $null in PowerShell)', async () => {
    const refs = [...new Set([...codeLines.join('\n').matchAll(/\[System\.Windows\.Automation\.[A-Za-z]+\]::[A-Za-z]+/g)].map((m) => m[0]))];
    assert.ok(refs.length >= 5, `expected several UI Automation references, found ${refs.length}`);
    await feed([emit('refs', `@(${refs.map((e) => `$(if ($null -eq (${e})) { 'MISSING ${e}' } else { 'ok' })`).join(', ')})`)]);
    const result: string[] = r('refs');
    assert.deepEqual(result.filter((x) => x !== 'ok'), [], `unknown identifiers: ${result.filter((x) => x !== 'ok').join('; ')}`);
    assert.equal(result.length, refs.length);
  });

  console.log('--- one element: type, name, id, rectangle, pattern availability (real functions, fake element) ---');
  await feed([
    emit('edit', element(`'15' 'Text editor' ${EDIT} (New-FakeValue 'hello world' $false $false) $null $false ${RECT} '' ''`)),
    emit('doc', element(`'' '' ${DOC} $null (New-FakeText ('a' * 40) $false $false) $false ${RECT} '' ''`)),
    emit('button', element(`'7' 'OK' ${BTN} $null $null $false ${RECT} '' ''`)),
    emit('emptyRect', element(`'8' '' ${BTN} $null $null $false (New-FakeRect 0 0 0 0 $true) '' ''`)),
    emit('boundsFault', element(`'9' 'Gone' ${BTN} $null $null $false ${RECT} 'bounds' ''`)),
    emit('stateFault', element(`'11' 'NoState' ${BTN} $null $null $false ${RECT} 'state' ''`)),
    emit('stale', element(`'12' 'Stale' ${EDIT} (New-FakeValue 'x' $false $false) $null $false ${RECT} 'current' ''`)),
    emit('typeFault', element(`'10' 'Odd' ${EDIT} (New-FakeValue 'x' $false $false) $null $false ${RECT} 'type' ''`)),
    emit('nameless', element(`'' '' ${BTN} $null $null $false ${RECT} '' ''`)),
    emit('namelessEdit', element(`'' '' ${EDIT} (New-FakeValue 'x' $false $false) $null $false ${RECT} '' ''`)),
  ]);
  await t('ControlType, name, AutomationId, rounded rectangle, offscreen/enabled and both pattern states are reported', async () => {
    const e = r('edit');
    assert.deepEqual({ id: e.id, name: e.name, type: e.type }, { id: '15', name: 'Text editor', type: 'ControlType.Edit' });
    assert.deepEqual(e.bounds, { x: 8, y: 41, width: 1000, height: 600 });
    assert.equal(e.offscreen, false);
    assert.equal(e.enabled, true);
    assert.deepEqual(e.patterns, { value: 'supported', text: 'unsupported' });
    assert.equal(e.propertyError, undefined);
    const d = r('doc');
    assert.equal(d.id, '');
    assert.deepEqual(d.patterns, { value: 'unsupported', text: 'supported' });
    assert.deepEqual(r('button').patterns, { value: 'unsupported', text: 'unsupported' });
    assert.equal(r('button').content, undefined, 'a button has no content field at all');
  });
  await t('a property that cannot be read is reported as such — never as a value, a false flag or an empty string', async () => {
    // Windows PowerShell 5.1 SWALLOWS an exception thrown by a property getter: the value is
    // $null. The script must not turn that into "off-screen: no", "enabled: no" or an empty id.
    assert.equal(r('emptyRect').bounds, null, 'an empty rectangle is null');
    assert.equal(r('boundsFault').bounds, null);
    assert.match(r('boundsFault').propertyError, /rectangle of the element could not be read/);
    assert.equal('offscreen' in r('stateFault'), false, 'unknown is absent, not false');
    assert.equal('enabled' in r('stateFault'), false);
    assert.equal(r('typeFault').type, '', 'a ControlType that could not be read is an empty string, not a guess');
    assert.equal(r('stale'), null, 'an element whose properties can no longer be read is dropped');
    assert.equal(r('nameless'), null, 'an element with nothing known about it is dropped');
    assert.notEqual(r('namelessEdit'), null, 'an unnamed editable control is kept');
    assert.equal(r('namelessEdit').type, 'ControlType.Edit');
  });

  console.log('--- the text of an editable control: read / empty / unavailable / withheld / skipped / failed ---');
  await feed([
    "$v1 = New-FakeValue 'hunter2' $false $false; $v2 = New-FakeValue 'x' $false $false; $d1 = New-FakeText 'display only' $true $false; $d2 = New-FakeText 'maybe' $null $false",
    emit('value', element(`'1' '' ${EDIT} (New-FakeValue 'hello world' $false $false) $null $false ${RECT} '' ''`)),
    emit('emptyValue', element(`'2' '' ${EDIT} (New-FakeValue '' $false $false) $null $false ${RECT} '' ''`)),
    emit('unavailable', element(`'3' '' ${EDIT} $null $null $false ${RECT} '' ''`)),
    emit('password', element(`'4' '' ${EDIT} $v1 $null $true ${RECT} '' ''`)),
    emit('passwordNoPattern', element(`'5' '' ${EDIT} $null $null $true ${RECT} '' ''`)),
    emit('passwordReads', '$v1.Current.Reads'),
    emit('passwordUnknown', element(`'11' '' ${EDIT} $v1 $null $false ${RECT} 'password' ''`)),
    emit('passwordUnknownReads', '$v1.Current.Reads'),
    emit('roDoc', element(`'6' '' ${DOC} $null $d1 $false ${RECT} '' ''`)),
    emit('roDocCalls', '@($d1.DocumentRange.Calls.ToArray())'),
    emit('roDocAttr', "@($d1.DocumentRange.AttrCalls | ForEach-Object { if ($null -eq $_) { 'NULL' } elseif ($_ -is [System.Windows.Automation.AutomationTextAttribute]) { 'id ' + $_.Id } else { $_.GetType().Name } })"),
    emit('expectedAttrId', '[System.Windows.Automation.TextPattern]::IsReadOnlyAttribute.Id'),
    emit('roUnknownDoc', element(`'7' '' ${DOC} $null $d2 $false ${RECT} '' ''`)),
    emit('roUnknownEdit', element(`'8' '' ${EDIT} (New-FakeValue 'an input' $null $false) $null $false ${RECT} '' ''`)),
    emit('budget', element(`'9' '' ${EDIT} $v2 $null $false ${RECT} '' ''`, '$false')),
    emit('budgetReads', '$v2.Current.Reads'),
    emit('readOnlyValue', element(`'10' '' ${EDIT} (New-FakeValue 'fixed' $true $false) $null $false ${RECT} '' ''`)),
  ]);
  await t('ValuePattern: the value is read; an empty value is "empty" — distinct from "unavailable"', async () => {
    assert.deepEqual(r('value').content, { status: 'ok', source: 'value', text: 'hello world', truncated: false });
    assert.deepEqual(r('emptyValue').content, { status: 'empty', source: 'value', text: '', truncated: false });
    assert.deepEqual(r('unavailable').content, { status: 'unavailable' });
  });
  await t('a password field is NEVER read — and a control that does not say whether it is one is treated as one', async () => {
    assert.deepEqual(r('password').content, { status: 'withheld', reason: 'password' });
    assert.deepEqual(r('passwordNoPattern').content, { status: 'withheld', reason: 'password' });
    assert.equal(r('passwordReads'), 0, 'the value getter of the password field never ran');
    assert.deepEqual(r('passwordUnknown').content, { status: 'withheld', reason: 'password' });
    assert.equal(r('passwordUnknownReads'), 0);
  });
  await t('a read-only document is skipped without reading a character of it', async () => {
    assert.deepEqual(r('roDoc').content, { status: 'skipped', reason: 'read-only' });
    assert.deepEqual(r('roDocCalls'), [], 'GetText was never called on the read-only document');
    assert.deepEqual(r('readOnlyValue').content, { status: 'skipped', reason: 'read-only' });
  });
  await t('the read-only question is asked with the REAL identifier (a misspelled one would be $null, and every Document would be skipped)', async () => {
    const asked: string[] = r('roDocAttr');
    assert.equal(asked.length, 1, 'the attribute was asked exactly once');
    assert.notEqual(asked[0], 'NULL', 'the script asked for attribute $null');
    assert.deepEqual(asked, [`id ${r('expectedAttrId')}`], 'it is TextPattern.IsReadOnlyAttribute');
  });
  await t('a Document that does not say whether it is read-only is skipped; an Edit is not held to that rule', async () => {
    assert.deepEqual(r('roUnknownDoc').content, { status: 'skipped', reason: 'read-only-status-unknown' });
    assert.deepEqual(r('roUnknownEdit').content, { status: 'ok', source: 'value', text: 'an input', truncated: false });
    // "Does not say" includes a read-only flag that could not be read at all.
    const doc = element(`'7b' '' ${DOC} (New-FakeValue 'displayed' $false $false $true) $null $false ${RECT} '' ''`);
    const edit = element(`'8b' '' ${EDIT} (New-FakeValue 'typed' $false $false $true) $null $false ${RECT} '' ''`);
    await feed([emit('roUnreadableDoc', doc), emit('roUnreadableEdit', edit)]);
    assert.deepEqual(r('roUnreadableDoc').content, { status: 'skipped', reason: 'read-only-status-unknown' });
    assert.deepEqual(r('roUnreadableEdit').content, { status: 'ok', source: 'value', text: 'typed', truncated: false });
  });
  await t('the per-snapshot read budget is honoured and says so — without reading either', async () => {
    assert.deepEqual(r('budget').content, { status: 'skipped', reason: 'text-read-budget' });
    assert.equal(r('budgetReads'), 0);
  });

  await feed([
    "$t1 = New-FakeText 'from text' $false $false; $t2 = New-FakeText 'never read' $false $true; $t3 = New-FakeText 'never read' $false $true",
    emit('textPreferred', element(`'1' '' ${DOC} (New-FakeValue 'from value' $false $false) $t1 $false ${RECT} '' ''`)),
    emit('textFails', element(`'2' '' ${DOC} (New-FakeValue 'from value' $false $false) $t2 $false ${RECT} '' ''`)),
    emit('bothFail', element(`'3' '' ${DOC} (New-FakeValue 'never read' $false $true) $t3 $false ${RECT} '' ''`)),
    emit('probeText', element(`'4' '' ${DOC} (New-FakeValue 'from value' $false $false) $null $false ${RECT} '' 'text'`)),
    emit('probeValue', element(`'5' '' ${DOC} $null (New-FakeText 'from text' $false $false) $false ${RECT} '' 'value'`)),
  ]);
  await t('TextPattern is preferred; ValuePattern is the fallback when the text read fails', async () => {
    assert.deepEqual(r('textPreferred').content, { status: 'ok', source: 'text', text: 'from text', truncated: false });
    assert.deepEqual(r('textFails').content, { status: 'ok', source: 'value', text: 'from value', truncated: false });
  });
  await t('when every way of reading fails, the result is an error with its message — never empty', async () => {
    assert.equal(r('bothFail').content.status, 'error');
    assert.match(r('bothFail').content.error, /E_FAIL from GetText/);
    assert.equal('text' in r('bothFail').content, false, 'no text is invented for a failed read');
  });
  await t('a VALUE that could not be read is an error, not "empty" — and the text pattern still wins when it works', async () => {
    // The swallowed getter exception would have made this an "empty" control.
    const onlyValue = element(`'3b' '' ${EDIT} (New-FakeValue 'never' $false $true) $null $false ${RECT} '' ''`);
    const both = element(`'3c' '' ${DOC} (New-FakeValue 'never' $false $true) $t1 $false ${RECT} '' ''`);
    await feed([
      emit('valueUnreadable', onlyValue),
      emit('textOverFailedValue', both),
      "$nt = New-FakeText '' $false $false; $nt.DocumentRange.NullText = $true",
      emit('nullText', element(`'3d' '' ${DOC} $null $nt $false ${RECT} '' ''`)),
    ]);
    assert.deepEqual(r('valueUnreadable').content, { status: 'error', error: 'the value of the control could not be read' });
    assert.deepEqual(r('textOverFailedValue').content, { status: 'ok', source: 'text', text: 'from text', truncated: false });
    assert.deepEqual(r('nullText').content, { status: 'error', error: 'the text of the control could not be read' });
  });
  await t('a pattern probe that fails is "error" with its message — not "unsupported"', async () => {
    const p = r('probeText');
    assert.deepEqual({ value: p.patterns.value, text: p.patterns.text }, { value: 'supported', text: 'error' });
    assert.match(p.patterns.textError, /probe failed/);
    assert.deepEqual(p.content, { status: 'ok', source: 'value', text: 'from value', truncated: false });
    const v = r('probeValue');
    assert.equal(v.patterns.value, 'error');
    assert.match(v.patterns.valueError, /probe failed/);
    assert.equal(v.content.source, 'text');
  });

  console.log('--- bounded reads: never a whole document, never inside a surrogate pair ---');
  await feed([
    "$long = New-FakeText ('a' * 2500) $false $false",
    emit('longText', element(`'1' '' ${DOC} $null $long $false ${RECT} '' ''`)),
    emit('longTextCalls', '@($long.DocumentRange.Calls.ToArray())'),
    emit('pair', element(`'2' '' ${DOC} $null (New-FakeText (('a' * 1999) + [char]0xD83D + [char]0xDE00 + ('b' * 10)) $false $false) $false ${RECT} '' ''`)),
    emit('longValue', element(`'3' '' ${EDIT} (New-FakeValue ('v' * 2501) $false $false) $null $false ${RECT} '' ''`)),
    emit('crlf', element(`'4' '' ${DOC} $null (New-FakeText ("line one" + [char]13 + [char]10 + "line two" + [char]9 + 'x') $false $false) $false ${RECT} '' ''`)),
  ]);
  await t('TextPattern: exactly cap+1 characters are requested; more than the cap is cut and flagged', async () => {
    const c = r('longText').content;
    assert.equal(c.status, 'ok');
    assert.equal(c.text.length, 2000);
    assert.equal(c.truncated, true);
    assert.deepEqual(r('longTextCalls'), [2001], 'GetText was called once, with the bound — never -1');
  });
  await t('truncation never splits a UTF-16 surrogate pair', async () => {
    const c = r('pair').content;
    assert.equal(c.truncated, true);
    assert.equal(c.text.length, 1999, 'cut before the pair, not inside it');
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(c.text), false, 'no lone high surrogate');
    assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(c.text), false, 'no lone low surrogate');
  });
  await t('ValuePattern: bounded the same way', async () => {
    const c = r('longValue').content;
    assert.equal(c.text.length, 2000);
    assert.equal(c.truncated, true);
  });
  await t('line breaks and tabs inside a value survive as text and reach the host as valid JSON', async () => {
    assert.equal(r('crlf').content.text, 'line one\r\nline two\tx');
  });

  console.log('--- the tree walk (the real loop): element cap, time budget, read budget, broken elements ---');
  await feed([
    "$script:many = @(1..305 | ForEach-Object { New-FakeEl ('id' + $_) ('Button ' + $_) 'ControlType.Button' $null $null $false (New-FakeRect 1 2 10 10 $false) '' '' })",
    ...walkInit,
    FAKE_ROOT,
    walk,
    emit('cap', '@{ count = $elements.Count; total = $total; truncated = $truncated; error = $uiaError; max = $MaxElements }'),
    '$script:many = @(1..60 | ForEach-Object { New-FakeSlowEl $_ })',
    ...walkInit,
    FAKE_ROOT,
    '$BudgetMs = 40',
    walk,
    emit('timeBudget', '@{ count = $elements.Count; total = $total; truncated = $truncated; error = $uiaError; elapsedMs = $elapsedMs }'),
    '$BudgetMs = 8000',
    "$script:many = @(1..11 | ForEach-Object { New-FakeEl ('e' + $_) '' 'ControlType.Edit' (New-FakeValue ('t' + $_) $false $false) $null $false (New-FakeRect 1 1 10 10 $false) '' '' })",
    ...walkInit,
    FAKE_ROOT,
    walk,
    emit('readBudget', "@{ count = $elements.Count; ok = @($elements | Where-Object { $_['content']['status'] -eq 'ok' }).Count; budget = @($elements | Where-Object { $_['content']['reason'] -eq 'text-read-budget' }).Count }"),
    "$script:many = @((New-FakeEl 'a' 'A' 'ControlType.Button' $null $null $false (New-FakeRect 1 1 5 5 $false) '' ''), (New-FakeEl 'b' 'B' 'ControlType.Button' $null $null $false (New-FakeRect 1 1 5 5 $false) 'current' ''), (New-FakeEl 'c' 'C' 'ControlType.Button' $null $null $false (New-FakeRect 1 1 5 5 $false) 'bounds' ''))",
    ...walkInit,
    FAKE_ROOT,
    walk,
    emit('broken', "@{ ids = @($elements | ForEach-Object { $_['id'] }); error = $uiaError }"),
  ]);
  await t('the element list is capped and the snapshot says it was cut short and how many there were', async () => {
    assert.deepEqual(r('cap'), { count: 300, total: 305, truncated: true, error: '', max: 300 });
  });
  await t('a slow tree stops at the time budget and says so', async () => {
    const w = r('timeBudget');
    assert.equal(w.truncated, true);
    assert.ok(w.count >= 1 && w.count < 60, `stopped after ${w.count} of 60 slow elements`);
    assert.ok(w.elapsedMs >= 40, `elapsed ${w.elapsedMs} ms`);
  });
  await t('only the first eight editable controls have their text read; the rest say why', async () => {
    assert.deepEqual(r('readBudget'), { count: 11, ok: 8, budget: 3 });
  });
  await t('an element that breaks mid-read is skipped; the others are still reported', async () => {
    assert.deepEqual(r('broken'), { ids: ['a', 'c'], error: '' });
  });

  console.log('--- the final output line (the real one) ---');
  await feed([
    sbLine,
    "[void]$sb.Append('Untitled - Notepad'); $app = 'notepad'",
    "$script:many = @((New-FakeEl '15' 'Text editor' 'ControlType.Document' $null (New-FakeText ('hello' + [char]13 + [char]10 + 'world') $false $false) $false (New-FakeRect 8 40 800 560 $false) '' ''), (New-FakeEl '1' ([string]([char]1) + 'ctl') 'ControlType.Button' $null $null $false (New-FakeRect 1 1 5 5 $false) '' ''))",
    ...walkInit,
    FAKE_ROOT,
    walk,
    output,
  ]);
  await t('the snapshot is one line of valid UTF-8 JSON with every honesty flag', async () => {
    const snapshot = untagged.at(-1);
    const rawLine = worker.rawLines.at(-1)!;
    assert.ok(snapshot, 'the output line was produced');
    assert.deepEqual(
      { title: snapshot.title, app: snapshot.app, max: snapshot.max, truncated: snapshot.truncated, error: snapshot.error, total: snapshot.total },
      { title: 'Untitled - Notepad', app: 'notepad', max: 300, truncated: false, error: '', total: 2 }
    );
    assert.equal(snapshot.elements.length, 2);
    assert.deepEqual(snapshot.elements[0].content, { status: 'ok', source: 'text', text: 'hello\r\nworld', truncated: false });
    // eslint-disable-next-line no-control-regex
    assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(rawLine), false, 'no raw control byte inside the JSON line');
    assert.equal(typeof snapshot.elapsedMs, 'number');
  });
} finally {
  worker.kill();
}

console.log(`\n${passed} passed, ${failed} failed (REAL shipped PowerShell functions + REAL worker mechanism; FAKE elements; nothing on the real desktop was read)`);
if (failed > 0) process.exitCode = 1;
