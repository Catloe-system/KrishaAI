/**
 * UI Automation element information (STAGE 2) — SYNTHETIC (client side).
 * ---------------------------------------------------------------------------
 * What Windows reports about a control must arrive intact and be told apart:
 *   - ControlType, name, AutomationId and the bounding rectangle;
 *   - whether ValuePattern / TextPattern are SUPPORTED, UNSUPPORTED or could
 *     not be probed;
 *   - the text of an editable control as a typed result: read / really empty /
 *     unavailable (no text pattern) / withheld (password, read-only document) /
 *     skipped (read budget) / failed. "Could not read" is never "empty".
 *   - a refusal, a timeout, a network failure and a cancellation are reported
 *     as what they are — never as "the screen was looked at and was empty".
 *
 * This suite runs the REAL normalizer (uiaSnapshot.ts) against a stubbed HTTP
 * replies and the REAL driver (krishaDriver.ts) with an injected UI Automation
 * reader. Nothing here touches a desktop, PowerShell or UI Automation: the
 * shipped PowerShell is covered by scripts/test-uia-snapshot-script.ts.
 *
 * Run: npx --no-install tsx scripts/test-uia-element-info.ts
 * (also part of `npm run test:repairs`)
 */
import assert from 'node:assert/strict';
import {
  EmergencyStopActiveError,
  ObservationUnavailableError,
  controlTypeName,
  isStopError,
  isTextControlType,
  readUiaSnapshot,
  readableContent,
  setUiaServerBaseUrl,
  visibleTextOf,
  type UiaElement,
  type UiaSnapshot,
} from '../src/agent/computerUseGoal/uiaSnapshot';
import { createKrishaDriver, textControlsOf, toContentRead, type KrishaDriverDeps } from '../src/agent/computerUseGoal/krishaDriver';
import { AbortedError } from '../src/agent/computerUseGoal/computerUseTypes';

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

/* ------------------------- stubbed server replies ------------------------ */
type Reply = { status?: number; body?: unknown; raw?: string; error?: Error };
let nextReply: Reply | Reply[] = {};
const httpCalls: { url: string; signal?: AbortSignal | null }[] = [];
const realFetch = globalThis.fetch;
let onFetch: ((init: RequestInit | undefined) => Promise<Reply> | Reply) | null = null;

function installFetch(): void {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    httpCalls.push({ url: String(input), signal: init?.signal ?? null });
    const reply = onFetch ? await onFetch(init) : takeReply();
    if (reply.error) throw reply.error;
    const status = reply.status ?? 200;
    const ok = status >= 200 && status < 300;
    const text = reply.raw ?? JSON.stringify(reply.body);
    return {
      ok,
      status,
      json: async () => {
        if (!ok && !reply.body && reply.raw === undefined) throw new SyntaxError('Unexpected token < in JSON');
        return JSON.parse(text);
      },
    };
  }) as typeof fetch;
}
function takeReply(): Reply {
  if (Array.isArray(nextReply)) return nextReply.length > 1 ? nextReply.shift()! : nextReply[0];
  return nextReply;
}
const abortError = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
const abortWhenSignalled = (init?: RequestInit): Promise<Reply> =>
  new Promise<Reply>((_, reject) => {
    if (init?.signal?.aborted) return reject(abortError());
    init?.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });

const snap = (elements: unknown[], extra: Record<string, unknown> = {}) => ({
  success: true,
  title: 'Untitled - Notepad',
  app: 'Notepad',
  elements,
  error: '',
  ...extra,
});
const editor = (extra: Record<string, unknown> = {}) => ({
  id: '15',
  name: 'Text editor',
  type: 'ControlType.Document',
  bounds: { x: 8, y: 40, width: 1000, height: 600 },
  offscreen: false,
  enabled: true,
  patterns: { value: 'unsupported', text: 'supported' },
  content: { status: 'empty', source: 'text', text: '', truncated: false },
  ...extra,
});
async function read(reply: Reply | Reply[] = {}, signal?: AbortSignal): Promise<UiaSnapshot | null> {
  nextReply = reply;
  return await readUiaSnapshot(signal);
}

setUiaServerBaseUrl('http://127.0.0.1:65535');
installFetch();

console.log('--- what one control reports (real normalizer, stubbed reply) ---');
await t('ControlType, name, AutomationId and the bounding rectangle arrive intact', async () => {
  const s = (await read({ body: snap([editor(), { id: '1', name: 'File', type: 'ControlType.MenuItem', bounds: { x: 10.4, y: 2.6, width: 40, height: 18 }, offscreen: false, enabled: true }]) }))!;
  const e = s.elements[0];
  assert.equal(e.id, '15');
  assert.equal(e.name, 'Text editor');
  assert.equal(e.type, 'ControlType.Document');
  assert.deepEqual(e.bounds, { x: 8, y: 40, width: 1000, height: 600 });
  assert.equal(e.offscreen, false);
  assert.equal(e.enabled, true);
  assert.equal(controlTypeName(e.type), 'Document');
  assert.equal(isTextControlType(e.type), true);
  assert.deepEqual(s.elements[1].bounds, { x: 10, y: 3, width: 40, height: 18 }, 'rounded to whole pixels');
  assert.equal(isTextControlType('ControlType.Button'), false);
  assert.equal(controlTypeName(undefined), '');
});

await t('ValuePattern: the value and whether it is read-only; the pattern availability is reported', async () => {
  const s = (await read({ body: snap([editor({
    type: 'ControlType.Edit',
    patterns: { value: 'supported', text: 'unsupported' },
    content: { status: 'ok', source: 'value', text: 'abc', truncated: false },
  })]) }))!;
  const e = s.elements[0];
  assert.deepEqual(e.patterns, { value: 'supported', text: 'unsupported' });
  assert.deepEqual(readableContent(e), { text: 'abc', truncated: false, source: 'value' });
});

await t('TextPattern: the document text, from a bounded read', async () => {
  const s = (await read({ body: snap([editor({ content: { status: 'ok', source: 'text', text: 'line one\r\nline two', truncated: false } })]) }))!;
  assert.deepEqual(readableContent(s.elements[0]), { text: 'line one\r\nline two', truncated: false, source: 'text' });
  const cut = (await read({ body: snap([editor({ content: { status: 'ok', source: 'text', text: 'x'.repeat(2000), truncated: true } })]) }))!;
  assert.equal(readableContent(cut.elements[0])?.truncated, true, 'a cut read says so');
});

console.log('--- empty, unavailable, withheld and failed are four different things ---');
await t('a control that really is empty reads as EMPTY — with an empty string, not as "unavailable"', async () => {
  const s = (await read({ body: snap([editor()]) }))!;
  assert.equal(s.elements[0].content?.status, 'empty');
  assert.deepEqual(readableContent(s.elements[0]), { text: '', truncated: false, source: 'text' });
});

await t('a control that exposes NO text pattern reads as UNAVAILABLE — not as an empty value', async () => {
  const s = (await read({ body: snap([editor({ patterns: { value: 'unsupported', text: 'unsupported' }, content: { status: 'unavailable' } })]) }))!;
  assert.deepEqual(s.elements[0].patterns, { value: 'unsupported', text: 'unsupported' });
  assert.deepEqual(s.elements[0].content, { status: 'unavailable' });
  assert.equal(readableContent(s.elements[0]), null, 'nothing was read, so there is no text to compare');
  // The same distinction survives into the driver's vocabulary.
  const unavailable = toContentRead({ status: 'unavailable' });
  assert.equal(unavailable.status, 'unavailable');
  assert.match((unavailable as any).detail, /no ValuePattern or TextPattern/);
  const empty = toContentRead({ status: 'empty', source: 'text', text: '', truncated: false });
  assert.deepEqual(empty, { status: 'empty', source: 'text', text: '', truncated: false });
  assert.equal(toContentRead(undefined).status, 'unavailable', 'no statement about the text is also "unavailable", never "empty"');
});

await t('a password field, a read-only document and the read budget are WITHHELD / SKIPPED, on purpose, and say why', async () => {
  const s = (await read({ body: snap([
    editor({ content: { status: 'withheld', reason: 'password' } }),
    editor({ content: { status: 'skipped', reason: 'read-only' } }),
    editor({ content: { status: 'skipped', reason: 'read-only-status-unknown' } }),
    editor({ content: { status: 'skipped', reason: 'text-read-budget' } }),
  ]) }))!;
  assert.deepEqual(s.elements.map((e) => e.content?.status), ['withheld', 'skipped', 'skipped', 'skipped']);
  for (const e of s.elements) assert.equal(readableContent(e), null);
  const reasons = s.elements.map((e) => (toContentRead(e.content) as any).detail as string);
  assert.match(reasons[0], /password field; its text is never read/);
  assert.match(reasons[1], /read-only; its text is not read/);
  assert.match(reasons[2], /does not say whether it is read-only/);
  assert.match(reasons[3], /more editable controls than are read in one look/);
  for (const r of reasons) assert.equal(toContentRead(s.elements[0].content).status, 'inaccessible');
  assert.equal((toContentRead({ status: 'withheld', reason: 'something-new' }) as any).detail, 'the text was not read (something-new)');
});

await t('a read that FAILED is an error with its message — never "empty", never "unsupported"', async () => {
  const s = (await read({ body: snap([editor({ content: { status: 'error', error: '0x80004005 (E_FAIL)' } })]) }))!;
  assert.deepEqual(s.elements[0].content, { status: 'error', error: '0x80004005 (E_FAIL)' });
  assert.equal(readableContent(s.elements[0]), null);
  assert.deepEqual(toContentRead(s.elements[0].content), { status: 'inaccessible', detail: 'reading the text failed (0x80004005 (E_FAIL))' });
  const noMessage = toContentRead({ status: 'error', error: '' }) as any;
  assert.equal(noMessage.detail, 'reading the text failed (the text could not be read)');
});

await t('a pattern probe that failed, or an answer the client does not know, is "error" — never "unsupported"', async () => {
  const s = (await read({ body: snap([editor({ patterns: { value: 'maybe', text: 'supported', valueError: 'x' }, content: { status: 'odd' } })]) }))!;
  assert.equal(s.elements[0].patterns?.value, 'error');
  assert.match(s.elements[0].patterns?.valueError ?? '', /could not be probed/);
  assert.equal(s.elements[0].patterns?.text, 'supported');
  assert.equal(s.elements[0].content?.status, 'error');
  assert.match((s.elements[0].content as any).error, /unknown content status "odd"/);
  assert.equal(readableContent(s.elements[0]), null);
});

await t('a property that is not there stays ABSENT (undefined) — it is not reported as an empty value', async () => {
  const s = (await read({ body: snap([
    { id: '7', name: 'OK' },
    { id: '8', name: 'Cancel', bounds: null },
    { id: '9', name: 'Apply', bounds: { x: 0, y: 0, width: 0, height: 0 } },
    { id: '10', name: 'Wide', bounds: { x: 'a', y: 0, width: 10, height: 10 } },
    { id: '', name: '', type: 'ControlType.Edit', content: { status: 'ok', source: 'value', text: 'unnamed', truncated: false } },
    { enabled: true, offscreen: false },
  ]) }))!;
  const [ok, cancel, apply, wide, unnamed, nothing] = s.elements;
  assert.equal(ok.type, undefined, 'no ControlType reported');
  assert.equal(ok.bounds, undefined);
  assert.equal(ok.offscreen, undefined);
  assert.equal(ok.enabled, undefined);
  assert.equal(ok.patterns, undefined, 'an older server sends no pattern information');
  assert.equal(ok.content, undefined, 'text is reported for editable controls only');
  assert.equal(cancel.bounds, undefined, 'an empty rectangle is "no bounds"');
  assert.equal(apply.bounds, undefined);
  assert.equal(wide.bounds, undefined);
  assert.equal(unnamed.id, '');
  assert.equal(unnamed.name, '');
  assert.ok(unnamed.content, 'an unnamed editor is kept: it is exactly the control a typing task must find');
  assert.equal(nothing, undefined, 'nothing at all is known about this element: it is dropped');
  const err = (await read({ body: snap([{ id: '1', name: 'Gone', propertyError: 'x'.repeat(400) }]) }))!;
  assert.equal(err.elements[0].propertyError?.length, 160, 'a property error is kept, bounded');
});

await t('control bytes that cannot be typed are stripped from a value; tabs and line breaks stay', async () => {
  const s = (await read({ body: snap([editor({ content: { status: 'ok', source: 'text', text: 'a\u0007b\tc\nd\re\u001bf\u007f', truncated: false } })]) }))!;
  assert.equal(readableContent(s.elements[0])?.text, 'ab\tc\nd\ref');
  const onlyBytes = (await read({ body: snap([editor({ content: { status: 'ok', source: 'text', text: '\u0001\u0002', truncated: false } })]) }))!;
  assert.equal(onlyBytes.elements[0].content?.status, 'empty', 'nothing readable is left: empty');
});

console.log('--- privacy ---');
await t('the text of an editable control never enters the visible text', async () => {
  const s = (await read({ body: snap([editor({ content: { status: 'ok', source: 'text', text: 'SECRET SYNTHETIC DOCUMENT TEXT', truncated: false } }), { id: '1', name: 'File' }]) }))!;
  const visible = visibleTextOf(s)!;
  assert.equal(visible, 'Text editor\nFile');
  assert.ok(!visible.includes('SECRET'), 'the document content is not part of what the model is shown');
  assert.equal(visibleTextOf(null), undefined);
  const controls = textControlsOf(s);
  assert.equal(controls.length, 1);
  assert.equal(controls[0].type, 'Document');
  assert.equal(controls[0].name, 'Text editor');
  assert.deepEqual(controls[0].bounds, { x: 8, y: 40, width: 1000, height: 600 });
  assert.equal((controls[0].content as any).text, 'SECRET SYNTHETIC DOCUMENT TEXT', 'it is available where it belongs: as the control\u2019s own text');
});

await t('a button is not a text control, even when a server reports a value for it', async () => {
  const s = (await read({ body: snap([{ id: '1', name: 'Display is 2', type: 'ControlType.Button', content: { status: 'ok', source: 'value', text: '2', truncated: false } }]) }))!;
  assert.equal(s.elements[0].name, 'Display is 2', 'the accessible name — how the Calculator result is read — is kept');
  assert.equal(s.elements[0].content, undefined, 'text is accepted for Edit/Document controls only');
  assert.deepEqual(textControlsOf(s), []);
  const typed = (await read({ body: snap([{ id: '', name: '', type: 'ControlType.Edit', content: { status: 'ok', source: 'value', text: 'unnamed', truncated: false } }]) }))!;
  assert.equal(textControlsOf(typed).length, 1);
  const untyped = (await read({ body: snap([{ id: '', name: '', content: { status: 'ok', source: 'value', text: 'x', truncated: false } }]) }))!;
  assert.deepEqual(textControlsOf(untyped), [], 'no ControlType, no text: it is not known to be an editable control');
});

console.log('--- an honest statement when the screen could not be looked at ---');
await t('the element list says when it was cut short, and how many elements there really were', async () => {
  const cut = (await read({ body: snap([editor()], { truncated: true, total: 463 }) }))!;
  assert.equal(cut.truncated, true);
  assert.equal(cut.total, 463);
  const whole = (await read({ body: snap([editor()]) }))!;
  assert.equal(whole.truncated, undefined);
  assert.equal(whole.total, undefined);
  const odd = (await read({ body: snap([editor()], { truncated: 'yes', total: 'many' }) }))!;
  assert.equal(odd.truncated, undefined);
  assert.equal(odd.total, undefined);
});

await t('a snapshot that RAN but produced no tree is null (the caller may fall back to an image)', async () => {
  assert.equal(await read({ body: { success: false, error: 'UI Automation is not available' } }), null);
  assert.equal((await read({ body: snap([]) }))!.elements.length, 0);
});

await t('the emergency stop (HTTP 423) is an ABORT, not a failure', async () => {
  await assert.rejects(read({ status: 423, body: {} }), (err: unknown) => err instanceof EmergencyStopActiveError && isStopError(err));
});

await t('a refusal is reported with its status and is distinguishable from a timeout', async () => {
  const cases: [number, unknown, RegExp][] = [
    [429, { error: 'Too many requests' }, /refused \(HTTP 429: Too many requests\)/],
    [403, { error: 'permission not granted' }, /HTTP 403: permission not granted/],
    [500, undefined, /HTTP 500/],
  ];
  for (const [status, body, re] of cases) {
    const err = (await read({ status, body }).catch((e) => e)) as ObservationUnavailableError;
    assert.ok(err instanceof ObservationUnavailableError, `HTTP ${status}`);
    assert.equal(err.status, status);
    assert.equal(err.timedOut, false);
    assert.match(err.message, re);
    assert.equal(isStopError(err), false);
  }
});

await t('a read that did not answer in time is reported as a TIMEOUT — never as an empty screen', async () => {
  const err = (await read({ error: abortError() }).catch((e) => e)) as ObservationUnavailableError;
  assert.ok(err instanceof ObservationUnavailableError);
  assert.equal(err.timedOut, true);
  assert.equal(err.status, 0);
  assert.match(err.message, /timed out/);
  // The server's own answer when it killed a hung worker: also a timeout, with its detail.
  const server = (await read({ status: 504, body: { success: false, error: 'PowerShell worker timed out' } }).catch((e) => e)) as ObservationUnavailableError;
  assert.ok(server instanceof ObservationUnavailableError);
  assert.equal(server.timedOut, true);
  assert.equal(server.status, 504);
  assert.match(server.message, /timed out \(PowerShell worker timed out\)/);
});

await t('a request that failed (server unreachable, reply not JSON, worker unavailable) is "could not look" — not "looked and found nothing"', async () => {
  const down = (await read({ error: new TypeError('fetch failed') }).catch((e) => e)) as ObservationUnavailableError;
  assert.ok(down instanceof ObservationUnavailableError);
  assert.equal(down.status, 0);
  assert.equal(down.timedOut, false);
  assert.match(down.message, /observation failed \(fetch failed\)/);
  const html = (await read({ status: 502, raw: '<html>bad gateway</html>' }).catch((e) => e)) as ObservationUnavailableError;
  assert.ok(html instanceof ObservationUnavailableError, 'a non-JSON error body still reports the status');
  assert.equal(html.status, 502);
  const worker = (await read({ status: 503, body: { success: false, error: 'PowerShell worker exited' } }).catch((e) => e)) as ObservationUnavailableError;
  assert.equal(worker.timedOut, false);
  assert.equal(worker.status, 503);
  assert.match(worker.message, /HTTP 503: PowerShell worker exited/);
});

await t('a cancelled observation is an abort, before and during the request', async () => {
  const pre = new AbortController();
  pre.abort();
  const callsBefore = httpCalls.length;
  await assert.rejects(read({}, pre.signal), (e: unknown) => e instanceof AbortedError);
  assert.equal(httpCalls.length, callsBefore, 'an already-cancelled read never reaches the server');
  onFetch = abortWhenSignalled;
  const ctl = new AbortController();
  const pending = read({}, ctl.signal);
  setTimeout(() => ctl.abort(), 20);
  await assert.rejects(pending, (e: unknown) => e instanceof AbortedError);
  onFetch = null;
});

console.log('--- the driver: what it does with a snapshot (injected reader) ---');
type UiaReader = NonNullable<KrishaDriverDeps['uia']>;
function driverWorld(uia: UiaReader) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const service = (name: string) =>
    new Proxy({}, {
      get: (_, fn: string) => async (...args: unknown[]) => {
        calls.push({ fn: `${name}.${String(fn)}`, args });
      },
    });
  const driver = createKrishaDriver({
    mouse: service('mouse') as any,
    keyboard: service('keyboard') as any,
    capture: async () => null,
    screenBounds: async () => ({ width: 1920, height: 1080 }),
    uia,
  });
  return { driver, calls };
}
const sample: UiaSnapshot = {
  title: 'Untitled - Notepad',
  app: 'Notepad',
  truncated: true,
  total: 61,
  elements: [
    { id: '15', name: 'Text editor', type: 'ControlType.Document', bounds: { x: 8, y: 40, width: 1000, height: 600 }, enabled: true, offscreen: false, patterns: { value: 'unsupported', text: 'supported' }, content: { status: 'ok', source: 'text', text: 'SYNTHETIC DOC', truncated: false } },
    { id: '1', name: 'File', type: 'ControlType.MenuItem', bounds: { x: 10, y: 3, width: 40, height: 18 } },
    { id: '2', name: 'Status' },
  ],
};

await t('observe(): window, visible names, elements with bounds, editable controls, and the cut-short flag', async () => {
  let reads = 0;
  const { driver } = driverWorld(async () => {
    reads++;
    return sample;
  });
  const o = await driver.observe();
  assert.equal(reads, 1);
  assert.deepEqual(o.activeWindow, { title: 'Untitled - Notepad', app: 'Notepad' });
  assert.equal(o.visibleText, 'Text editor\nFile\nStatus');
  assert.ok(!o.visibleText?.includes('SYNTHETIC DOC'), 'the document text is not in the visible text');
  assert.deepEqual(o.screen, { width: 1920, height: 1080 });
  assert.equal(o.snapshotTruncated, true);
  assert.deepEqual(o.elements, [
    { id: '15', name: 'Text editor', role: 'Document', bounds: { x: 8, y: 40, width: 1000, height: 600 } },
    { id: '1', name: 'File', role: 'MenuItem', bounds: { x: 10, y: 3, width: 40, height: 18 } },
  ], 'only elements that have a rectangle; "Status" has none');
  assert.equal(o.textControls?.length, 1);
  assert.equal(o.textControls?.[0].type, 'Document');
  assert.equal((o.textControls?.[0].content as any).text, 'SYNTHETIC DOC');
  assert.equal(typeof o.fingerprint, 'string');
});

await t('change detection SEES typed text (names alone would never change)', async () => {
  let text = 'one';
  const { driver } = driverWorld(async () => ({ ...sample, elements: [{ ...sample.elements[0], content: { status: 'ok', source: 'text', text, truncated: false } }] }));
  const a = await driver.observe();
  const b = await driver.observe();
  assert.equal(a.fingerprint, b.fingerprint, 'same text, same fingerprint');
  text = 'one two';
  const c = await driver.observe();
  assert.notEqual(c.fingerprint, a.fingerprint, 'the typed text changed the screen');
});

await t('readTextControls() takes a FRESH look and reports what it could not read', async () => {
  let reads = 0;
  let text = '';
  const { driver } = driverWorld(async () => {
    reads++;
    text += 'x';
    return { ...sample, elements: [{ ...sample.elements[0], content: { status: 'ok', source: 'text', text, truncated: false } }, sample.elements[1]] };
  });
  const first = await driver.readTextControls!();
  assert.equal(reads, 1);
  assert.equal(first.window?.title, 'Untitled - Notepad');
  assert.equal(first.truncated, true);
  assert.equal(first.controls.length, 1, 'buttons and menus are not text controls');
  assert.equal((first.controls[0].content as any).text, 'x');
  const second = await driver.readTextControls!();
  assert.equal(reads, 2, 'a second read is a second look');
  assert.equal((second.controls[0].content as any).text, 'xx');
  const { driver: blind } = driverWorld(async () => null);
  await assert.rejects(blind.readTextControls!(), (e: unknown) => e instanceof ObservationUnavailableError && /produced no result/.test(e.message));
});

await t('the capabilities say what the driver can do — and what it still cannot', () => {
  const { driver } = driverWorld(async () => sample);
  assert.deepEqual(driver.capabilities, { activeWindow: true, visibleText: true, readElement: true, launch: true, focus: false, clickText: false, readContent: true });
});

await t('every input and every read carries the run\u2019s cancellation signal; once stopped, nothing more is sent', async () => {
  const seen: (AbortSignal | undefined)[] = [];
  const { driver, calls } = driverWorld(async (signal) => {
    seen.push(signal);
    return sample;
  });
  const run = new AbortController();
  driver.setAbortSignal!(run.signal);
  await driver.observe();
  await driver.perform({ type: 'click', x: 10, y: 10 });
  await driver.perform({ type: 'type', text: 'hi' });
  await driver.perform({ type: 'key', keys: 'Ctrl+End' });
  await driver.perform({ type: 'key', keys: 'enter' });
  await driver.perform({ type: 'scroll', dy: 3 });
  await driver.perform({ type: 'move', x: 1, y: 1 });
  await driver.perform({ type: 'wait', ms: 1 });
  await driver.readTextControls!();
  assert.equal(seen.length, 2);
  assert.ok(seen.every((s) => s === run.signal), 'the reader gets the signal of the run');
  const last = (fn: string) => calls.filter((c) => c.fn === fn).at(-1)!.args;
  assert.deepEqual(last('mouse.click')[0], 'left');
  assert.deepEqual(last('mouse.click')[1], { coordinates: { x: 10, y: 10 }, verify: false });
  assert.equal(last('mouse.click')[2], run.signal);
  assert.deepEqual(last('keyboard.type'), ['hi', { verify: false }, run.signal]);
  assert.deepEqual(last('keyboard.hotkey'), [['ctrl'], 'end', { verify: false }, run.signal]);
  assert.deepEqual(last('keyboard.pressKey'), ['enter', { verify: false }, run.signal]);
  assert.equal(last('keyboard.pressKey').length, 3, 'a single key is pressed, not a chord');
  assert.equal(last('mouse.scroll')[1], run.signal);
  assert.equal(last('mouse.moveTo')[1], run.signal);
  await assert.rejects(driver.perform({ type: 'click_text', text: 'File' } as any), /does not provide yet/, 'click_text is still not implemented: it refuses instead of clicking blind');
  const sent = calls.length;
  const readsBefore = seen.length;
  run.abort();
  await assert.rejects(driver.observe(), (e: unknown) => e instanceof AbortedError);
  await assert.rejects(driver.perform({ type: 'type', text: 'more' }), (e: unknown) => e instanceof AbortedError);
  await assert.rejects(driver.readTextControls!(), (e: unknown) => e instanceof AbortedError);
  assert.equal(calls.length, sent, 'no input was sent after the stop');
  assert.equal(seen.length, readsBefore, 'the screen was not read again after the stop');
});

await t('a transient failure is retried a bounded number of times; a refusal or a timeout is not retried at all', async () => {
  // status 0 twice, then a snapshot: three reads, one observation.
  let n = 0;
  const flaky = driverWorld(async () => {
    n++;
    if (n <= 2) throw new ObservationUnavailableError('observation failed (fetch failed)', 0);
    return sample;
  });
  assert.equal((await flaky.driver.observe()).activeWindow?.title, 'Untitled - Notepad');
  assert.equal(n, 3);
  // status 0 for good: exactly three reads, then the failure is reported.
  n = 0;
  const down = driverWorld(async () => {
    n++;
    throw new ObservationUnavailableError('observation failed (fetch failed)', 0);
  });
  const err = (await down.driver.observe().catch((e) => e)) as ObservationUnavailableError;
  assert.ok(err instanceof ObservationUnavailableError);
  assert.equal(n, 3, 'two retries, then the truth');
  // A refusal (429), a server error that keeps happening (503) and a timeout: one read each.
  for (const failure of [new ObservationUnavailableError('refused (HTTP 429)', 429), new ObservationUnavailableError('timed out', 0, true)]) {
    n = 0;
    const once = driverWorld(async () => {
      n++;
      throw failure;
    });
    await assert.rejects(once.driver.observe(), (e: unknown) => e === failure);
    assert.equal(n, 1, failure.message);
  }
  // 503 is a server error: transient (retried), and then reported.
  n = 0;
  const broken = driverWorld(async () => {
    n++;
    throw new ObservationUnavailableError('refused (HTTP 503)', 503);
  });
  await assert.rejects(broken.driver.observe(), /HTTP 503/);
  assert.equal(n, 3);
});

await t('the emergency stop, seen through the reader, is an abort', async () => {
  const { driver } = driverWorld(async () => {
    throw new EmergencyStopActiveError();
  });
  await assert.rejects(driver.observe(), (e: unknown) => e instanceof AbortedError && /emergency stop/.test(e.message));
});

await t('a launch verifies the Start-menu search before a single character is typed, with the run\u2019s signal', async () => {
  const { driver, calls } = driverWorld(async (signal) => {
    assert.ok(signal, 'the reader is given the signal');
    return sample;
  });
  const run = new AbortController();
  driver.setAbortSignal!(run.signal);
  await assert.rejects(driver.perform({ type: 'launch', app: 'Notepad' }), /Start-menu search did not open/);
  const names = calls.map((c) => c.fn);
  assert.deepEqual(names, ['keyboard.pressKey'], 'only the Win key was pressed; nothing was typed into an unknown window');
  assert.deepEqual(calls[0].args, ['win', { verify: false }, run.signal]);
});

globalThis.fetch = realFetch;
console.log(`\n${passed} passed, ${failed} failed (synthetic: no desktop, no PowerShell, no UI Automation)`);
if (failed > 0) process.exitCode = 1;
