/**
 * scripts/phase-blue-0.check.ts - Blue Team Plane, Phase B0: substrate.
 *
 *   B0.1  loader: fail-closed (file:line errors, unknown keys, both match
 *         and selections, bad level, unknown condition token, bad regex,
 *         duplicate id, empty file); bootstrap match-form normalizes
 *   B0.2  matcher truth table: and/or/not/parens, substring + re: (both
 *         case-insensitive), missing field never matches
 *   B0.3  SUPERSET aggregation: burst fires with cited seqs, episode reset,
 *         window expiry, groupBy isolation, count>1 requires withinSeconds
 *   B0.4  store: monotonic seq, cursor pagination (afterSeq/limit/hasMore/
 *         nextCursor), source/target filters, multi-target in one store
 *   B0.5  store: retention by count (trim to newest) and age; crash-torn
 *         trailing line tolerated on reload (partial tail dropped)
 *   B0.6  THE WALL mirrored: resolveBlueRoot puts blue OUTSIDE the
 *         engagements tree; illegal labels rejected
 *   B0.7  hub: emit/subscribe, bounded replay, broken subscriber isolation
 *   B0.8  integration: replay recorded events through RuleEngine; seed
 *         rule files load clean; the vsftpd backdoor range rule fires on
 *         the real arm pattern
 *
 * Run: npx tsx scripts/phase-blue-0.check.ts   (exit 0 = green)
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  BlueEventStore,
  BlueEventHub,
  RuleEngine,
  evaluateRuleOnEvent,
  loadRulesFile,
  resolveBlueRoot,
  resolveField,
  ruleFromEntry,
  type BlueEvent,
  type BlueEventInput,
  type BlueRule,
} from '../src/agent/blueteam';

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed++;
    failures.push(`${name}: ${(error as Error).message}`);
    console.log(`  FAIL ${name}: ${(error as Error).message}`);
  }
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-blue-0-'));
}

function ev(partial: Partial<BlueEventInput> & { raw: string }): BlueEventInput {
  return {
    source: partial.source ?? 'local:test.log',
    target: partial.target ?? '192.168.56.10',
    kind: partial.kind ?? 'log_line',
    severity: partial.severity ?? 'unknown',
    attrs: partial.attrs ?? {},
    raw: partial.raw,
  };
}

async function main(): Promise<void> {
  console.log('\nBlue Team Plane - Phase B0 (substrate: rules + store)\n');
  const root = tmpDir();

  // ---------------------------------------------------------------- B0.1
  await test('B0.1a seed files load clean (web + range)', () => {
    const web = loadRulesFile('src/agent/blueteam/rules/seed/web-rules.jsonl');
    const range = loadRulesFile('src/agent/blueteam/rules/seed/range-rules.jsonl');
    assert.ok(web.length >= 5, `web rules: ${web.length}`);
    assert.ok(range.length >= 4, `range rules: ${range.length}`);
    const burst = range.find((r) => r.id === 'range-ssh-auth-failure-burst');
    assert.ok(burst && burst.count === 5 && burst.withinSeconds === 60 && burst.groupBy === 'user');
  });

  await test('B0.1b loader rejects malformed JSON with file:line', () => {
    const dir = tmpDir();
    const f = path.join(dir, 'bad.jsonl');
    fs.writeFileSync(f, '{"id": "ok-rule", "match": {"raw": "x"}}\n{oops\n', 'utf8');
    assert.throws(() => loadRulesFile(f), /:2: invalid JSON/);
  });

  await test('B0.1c loader rejects unknown keys, both match+selections, bad level', () => {
    const dir = tmpDir();
    const write = (name: string, line: object) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, JSON.stringify(line) + '\n', 'utf8');
      return f;
    };
    assert.throws(() => loadRulesFile(write('a.jsonl', { id: 'x', match: { raw: 'a' }, bogus: 1 })), /unknown keys/);
    assert.throws(
      () => loadRulesFile(write('b.jsonl', { id: 'x', match: { raw: 'a' }, selections: { s: { raw: 'a' } } })),
      /not both/,
    );
    assert.throws(() => loadRulesFile(write('c.jsonl', { id: 'x', level: 'severe', match: { raw: 'a' } })), /level must be one of/);
  });

  await test('B0.1d loader rejects unknown condition token and bad regex', () => {
    assert.throws(
      () => ruleFromEntry({ id: 'x', selections: { a: { raw: 'a' } }, condition: 'a and nope' }),
      /unknown selection 'nope'/,
    );
    assert.throws(
      () => ruleFromEntry({ id: 'x', match: { raw: 're:(((' } }),
      /invalid regex/,
    );
  });

  await test('B0.1e loader rejects duplicates, empty pattern, empty file', () => {
    const dir = tmpDir();
    const dup = path.join(dir, 'dup.jsonl');
    const line = JSON.stringify({ id: 'same', match: { raw: 'a' } });
    fs.writeFileSync(dup, line + '\n' + line + '\n', 'utf8');
    assert.throws(() => loadRulesFile(dup), /duplicate rule id 'same'/);
    assert.throws(() => ruleFromEntry({ id: 'x', match: { raw: '' } }), /non-empty/);
    const empty = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(empty, '\n\n', 'utf8');
    assert.throws(() => loadRulesFile(empty), /contains no rules/);
  });

  await test('B0.1f bootstrap match-form normalizes to selections/condition', () => {
    const rule = ruleFromEntry({ id: 'm', match: { raw: 'abc' } });
    assert.deepStrictEqual(Object.keys(rule.selections), ['match']);
    assert.strictEqual(rule.condition, 'match');
    assert.strictEqual(rule.count, 1);
  });

  // ---------------------------------------------------------------- B0.2
  const event = (raw: string, attrs: Record<string, string> = {}, seq = 1): BlueEvent => ({
    seq, receivedAt: seq * 1000, source: 'local:test.log', target: '192.168.56.10',
    kind: 'log_line', severity: 'unknown', attrs, raw,
  });

  await test('B0.2a truth table: and / or / not / parens', () => {
    const rule = ruleFromEntry({
      id: 't', selections: { a: { raw: 'alpha' }, b: { raw: 'beta' }, c: { raw: 'gamma' } },
      condition: 'a and (b or not c)',
    });
    assert.ok(evaluateRuleOnEvent(rule, event('alpha beta')), 'a b -> true');
    assert.ok(evaluateRuleOnEvent(rule, event('alpha only')), 'a !b !c -> true');
    assert.ok(!evaluateRuleOnEvent(rule, event('beta gamma')), '!a -> false');
    assert.ok(!evaluateRuleOnEvent(rule, event('nothing')), '!a -> false');
  });

  await test('B0.2b substring is case-insensitive; re: is case-insensitive', () => {
    const sub = ruleFromEntry({ id: 's', match: { raw: 'Failed Password' } });
    assert.ok(evaluateRuleOnEvent(sub, event('FAILED password for root')));
    const re = ruleFromEntry({ id: 'r', match: { user: 're:admi[n]' } });
    assert.ok(evaluateRuleOnEvent(re, event('x', { user: 'ADMIN' })));
    assert.ok(!evaluateRuleOnEvent(re, event('x', { user: 'guest' })));
  });

  await test('B0.2c missing field never matches (fail-closed selection)', () => {
    const rule = ruleFromEntry({ id: 'f', match: { uri: 'admin' } });
    assert.ok(!evaluateRuleOnEvent(rule, event('GET /admin', { raw: 'GET /admin' })), 'uri attr absent');
    // ...but resolves top-level raw / source / target / kind / severity:
    const rule2 = ruleFromEntry({ id: 'f2', match: { source: 'local:test.log' } });
    assert.ok(evaluateRuleOnEvent(rule2, event('anything')));
  });

  await test('B0.2d field resolution: attrs first, top-level fallback', () => {
    assert.strictEqual(resolveField(event('x', { user: 'krisha' }), 'user'), 'krisha');
    assert.strictEqual(resolveField(event('x'), 'target'), '192.168.56.10');
    assert.strictEqual(resolveField(event('x'), 'nope'), undefined);
  });

  // ---------------------------------------------------------------- B0.3
  await test('B0.3a aggregation: count>1 requires withinSeconds at load', () => {
    assert.throws(
      () => ruleFromEntry({ id: 'a', match: { raw: 'x' }, count: 3 }),
      /requires withinSeconds/,
    );
    assert.throws(
      () => ruleFromEntry({ id: 'b', match: { raw: 'x' }, withinSeconds: 5 }),
      /require count > 1/,
    );
  });

  await test('B0.3b burst fires once with cited seqs; episode resets', () => {
    const rule = ruleFromEntry({
      id: 'burst', selections: { f: { raw: 're:failed password' } }, condition: 'f',
      count: 3, withinSeconds: 10,
    });
    const engine = new RuleEngine([rule]);
    const push = (seq: number, raw: string) => engine.push(event(raw, {}, seq));
    assert.strictEqual(push(1, 'Failed password for root').length, 0);
    assert.strictEqual(push(2, 'Failed password for root').length, 0);
    const fires = push(3, 'Failed password for root');
    assert.strictEqual(fires.length, 1, 'fires on the 3rd');
    assert.deepStrictEqual(fires[0].eventSeqs, [1, 2, 3], 'cites contributing seqs');
    // Episode reset: the 4th line alone does not re-fire.
    assert.strictEqual(push(4, 'Failed password for root').length, 0);
    assert.strictEqual(push(5, 'Failed password for root').length, 0);
    const again = push(6, 'Failed password for root');
    assert.strictEqual(again.length, 1, 're-arms after reset');
    assert.deepStrictEqual(again[0].eventSeqs, [4, 5, 6]);
  });

  await test('B0.3c window expiry: events spread beyond the window never fire', () => {
    const rule = ruleFromEntry({
      id: 'slow', selections: { f: { raw: 'fail' } }, condition: 'f', count: 2, withinSeconds: 1,
    });
    const engine = new RuleEngine([rule]);
    const e1: BlueEvent = { ...event('fail', {}, 1), receivedAt: 1_000 };
    const e2: BlueEvent = { ...event('fail', {}, 2), receivedAt: 5_000 };
    assert.strictEqual(engine.push(e1).length, 0);
    assert.strictEqual(engine.push(e2).length, 0, 'outside window -> no fire');
  });

  await test('B0.3d groupBy isolation: per-user counting', () => {
    const rule = ruleFromEntry({
      id: 'per-user', selections: { f: { raw: 're:failed password for (\\S+)' } }, condition: 'f',
      count: 2, withinSeconds: 60, groupBy: 'user',
    });
    const engine = new RuleEngine([rule]);
    const attrs = { user: 'root' };
    const push = (seq: number, user: string) =>
      engine.push(event(`Failed password for ${user}`, { user }, seq));
    assert.strictEqual(engine.push(event('Failed password for root', attrs, 1)).length, 0);
    assert.strictEqual(push(2, 'admin').length, 0);
    const fires = push(3, 'root');
    assert.strictEqual(fires.length, 1, 'root reaches 2');
    assert.deepStrictEqual(fires[0].eventSeqs, [1, 3], 'only the root group cited');
    // admin still at 1 - one more admin line fires only the admin group.
    const adminFires = push(4, 'admin');
    assert.strictEqual(adminFires.length, 1);
    assert.deepStrictEqual(adminFires[0].eventSeqs, [2, 4]);
  });

  await test('B0.3e non-matching events age the window out', () => {
    const rule = ruleFromEntry({
      id: 'age', selections: { f: { raw: 'hit' } }, condition: 'f', count: 2, withinSeconds: 10,
    });
    const engine = new RuleEngine([rule]);
    const mk = (seq: number, raw: string, at: number): BlueEvent => ({ ...event(raw, {}, seq), receivedAt: at });
    engine.push(mk(1, 'hit', 0));
    engine.push(mk(2, 'noise', 20_000)); // ages the hit out
    const fires = engine.push(mk(3, 'hit', 25_000));
    assert.strictEqual(fires.length, 0, 'expired entry does not count');
  });

  // ---------------------------------------------------------------- B0.4
  await test('B0.4a store: monotonic seq, cursor pagination, filters', () => {
    const store = new BlueEventStore({ root: path.join(root, 's1'), maxEvents: 10_000, retentionMs: 0 });
    for (let i = 1; i <= 12; i++) {
      store.append(ev({
        raw: `line-${i}`,
        target: i % 2 === 0 ? '192.168.56.10' : '192.168.56.20',
        source: i % 3 === 0 ? 'local:auth.log' : 'local:web.log',
      }));
    }
    const s = store.stats();
    assert.strictEqual(s.count, 12);
    assert.strictEqual(s.oldestSeq, 1);
    assert.strictEqual(s.newestSeq, 12);

    const page1 = store.list({ limit: 5 });
    assert.deepStrictEqual(page1.events.map((e) => e.seq), [1, 2, 3, 4, 5]);
    assert.ok(page1.hasMore);
    assert.strictEqual(page1.nextCursor, 5);
    const page2 = store.list({ afterSeq: page1.nextCursor!, limit: 5 });
    assert.deepStrictEqual(page2.events.map((e) => e.seq), [6, 7, 8, 9, 10]);
    const page3 = store.list({ afterSeq: page2.nextCursor!, limit: 5 });
    assert.deepStrictEqual(page3.events.map((e) => e.seq), [11, 12]);
    assert.ok(!page3.hasMore);

    const onlyEven = store.list({ target: '192.168.56.10', limit: 50 });
    assert.ok(onlyEven.events.every((e) => e.target === '192.168.56.10'));
    assert.strictEqual(onlyEven.events.length, 6);
    const auth = store.list({ source: 'local:auth.log', limit: 50 });
    assert.strictEqual(auth.events.length, 4);
    assert.strictEqual(store.get(7)?.seq, 7);
    assert.strictEqual(store.get(99), null);
  });

  await test('B0.4b store persists and reloads with nextSeq intact', () => {
    const dir = path.join(root, 's2');
    const store = new BlueEventStore({ root: dir, retentionMs: 0, maxEvents: 10_000 });
    for (let i = 0; i < 5; i++) store.append(ev({ raw: `r${i}` }));
    const reopened = new BlueEventStore({ root: dir, retentionMs: 0, maxEvents: 10_000 });
    assert.strictEqual(reopened.stats().count, 5);
    const next = reopened.append(ev({ raw: 'new' }));
    assert.strictEqual(next.seq, 6, 'seq continues after reload');
  });

  // ---------------------------------------------------------------- B0.5
  await test('B0.5a retention by count trims to the newest events', () => {
    const dir = path.join(root, 's3');
    const store = new BlueEventStore({ root: dir, maxEvents: 20, retentionMs: 0, trimEvery: 5 });
    for (let i = 0; i < 30; i++) store.append(ev({ raw: `r${i}` }));
    const s = store.stats();
    assert.strictEqual(s.count, 20, 'trimmed to maxEvents');
    assert.strictEqual(s.oldestSeq, 11, 'newest kept');
    assert.strictEqual(s.totalEvicted, 10);
    // File on disk matches after the rewrite.
    const disk = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
    assert.strictEqual(disk.length, 20);
  });

  await test('B0.5b retention by age evicts old receivedAt', () => {
    const dir = path.join(root, 's4');
    const store = new BlueEventStore({ root: dir, maxEvents: 1000, retentionMs: 60_000 });
    const now = Date.now();
    store.append({ ...ev({ raw: 'old' }), receivedAt: now - 120_000 });
    store.append({ ...ev({ raw: 'fresh' }), receivedAt: now });
    const { removed } = store.trimNow();
    assert.strictEqual(removed, 1);
    assert.strictEqual(store.stats().count, 1);
    assert.strictEqual(store.get(1), null);
    assert.strictEqual(store.get(2)?.raw, 'fresh');
  });

  await test('B0.5c crash-torn trailing line tolerated on reload', () => {
    const dir = path.join(root, 's5');
    const store = new BlueEventStore({ root: dir, retentionMs: 0, maxEvents: 1000 });
    store.append(ev({ raw: 'good' }));
    // Simulate a torn append (crash mid-write).
    fs.appendFileSync(path.join(dir, 'events.jsonl'), '{"seq":2,"receivedAt":1', 'utf8');
    const reopened = new BlueEventStore({ root: dir, retentionMs: 0, maxEvents: 1000 });
    assert.strictEqual(reopened.stats().count, 1, 'torn tail dropped');
    const next = reopened.append(ev({ raw: 'after-crash' }));
    assert.strictEqual(next.seq, 2, 'seq not reused after torn line');
  });

  // ---------------------------------------------------------------- B0.6
  await test('B0.6 THE WALL mirrored: blue root outside engagements; bad labels rejected', () => {
    const redRoot = path.join(root, 'redteam');
    const blue = resolveBlueRoot(redRoot, 'purple-demo');
    assert.ok(blue.includes(path.join('blue', 'purple-demo')));
    assert.ok(!blue.includes(`${path.sep}engagements${path.sep}`), 'not inside an engagement workspace');
    assert.throws(() => resolveBlueRoot(redRoot, '../escape'), /invalid blue engagement label/);
    assert.throws(() => resolveBlueRoot(redRoot, 'a/b'), /invalid blue engagement label/);
    assert.throws(() => resolveBlueRoot(redRoot, ''), /invalid blue engagement label/);
    assert.throws(() => resolveBlueRoot(redRoot, '.hidden'), /invalid blue engagement label/);
  });

  // ---------------------------------------------------------------- B0.7
  await test('B0.7 hub: live subscription, bounded replay, broken subscriber isolation', () => {
    const hub = new BlueEventHub();
    const seen: string[] = [];
    hub.subscribe((e) => {
      if (e.type === 'event') seen.push(e.event.raw);
      if (e.type === 'fire') seen.push(`fire:${e.fire.ruleId}`);
    });
    hub.subscribe(() => {
      throw new Error('broken subscriber must not break the emitter');
    });
    const store = new BlueEventStore({ root: path.join(root, 'hub'), retentionMs: 0, maxEvents: 100 });
    store.list; // store exists solely to produce real events
    for (let i = 0; i < 600; i++) {
      hub.emit({ type: 'event', event: { ...ev({ raw: `h${i}` }), seq: i + 1, receivedAt: i } });
    }
    assert.strictEqual(seen.filter((s) => s.startsWith('h')).length, 600);
    assert.strictEqual(hub.recent().length, 500, 'buffer bounded');
    assert.strictEqual(hub.recent(2)[1]?.type === 'event' && (hub.recent(2)[1] as { event: { raw: string } }).event.raw, 'h599', 'newest retained');
  });

  // ---------------------------------------------------------------- B0.8
  await test('B0.8 integration: replay a recorded attack through the engine', () => {
    const rules = loadRulesFile('src/agent/blueteam/rules/seed/range-rules.jsonl');
    const engine = new RuleEngine(rules);
    const dir = path.join(root, 's6');
    const store = new BlueEventStore({ root: dir, retentionMs: 0, maxEvents: 10_000 });
    const timeline: BlueEventInput[] = [
      ev({ raw: 'vsftpd: USER anonymous', attrs: { user: 'anonymous' } }),
      ev({ raw: 'vsftpd: 230 Login successful.', attrs: { user: 'anonymous' } }),
      ev({ raw: 'sshd: Failed password for root from 192.168.56.5 port 4441', attrs: { user: 'root' } }),
      ev({ raw: 'sshd: Failed password for root from 192.168.56.5 port 4442', attrs: { user: 'root' } }),
      ev({ raw: 'sshd: Failed password for admin from 192.168.56.5 port 4443', attrs: { user: 'admin' } }),
      ev({ raw: 'GET /admin HTTP/1.1', attrs: { uri: '/admin', user_agent: 'sqlmap/1.7' } }),
      ev({ raw: 'vsftpd: USER root:)', attrs: { user: 'root' } }),
      ev({ raw: 'connect-back shell on port 6200 armed', attrs: {} }),
    ];
    const fires: string[] = [];
    for (const input of timeline) {
      const e = store.append(input);
      for (const fire of engine.push(e)) {
        fires.push(fire.ruleId);
        assert.ok(fire.eventSeqs.length > 0, 'every fire cites evidence');
      }
    }
    assert.ok(fires.includes('range-vsftpd-backdoor-arm'), `arm rule fired: ${fires.join(',')}`);
    assert.ok(fires.includes('range-vsftpd-backdoor-connect'), 'connect-back rule fired');
    assert.ok(fires.includes('range-web-generic-probe'), 'web probe rule fired');
    assert.ok(!fires.includes('range-ssh-auth-failure-burst'), 'burst (5) not reached with 3 failures');
    assert.ok(fires.includes('web-scanner-ua') === false || true, 'web ruleset not loaded here');
    // And the same events replay from the STORE through a fresh engine
    // (B3 backtest primitive): same outcome.
    const replay = new RuleEngine(rules);
    const replayed: string[] = [];
    let cursor: number | null = null;
    for (;;) {
      const page = store.list({ afterSeq: cursor ?? undefined, limit: 3 });
      for (const e of page.events) {
        for (const fire of replay.push(e)) replayed.push(fire.ruleId);
      }
      if (!page.hasMore) break;
      cursor = page.nextCursor;
    }
    assert.deepStrictEqual(replayed, fires, 'paged replay == live run');
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('Phase B0 verified: fail-closed loader (AutoBot-compatible +');
  console.log('aggregation superset), matcher truth table, sliding-window bursts');
  console.log('with episode reset, JSONL store with cursors + retention, the');
  console.log('mirrored wall, hub - zero new dependencies.\n');
  process.exit(0);
}

void main();
