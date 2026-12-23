/**
 * Phase 2C — route/auth consistency drift guard.
 *
 * Two layers protect mutations: ENFORCED_ROUTES (rate → stop → permission →
 * audit) and operatorAuth (path-sensitive + method-aware token check). Keeping
 * those lists in sync by hand is a maintenance risk. This structural test
 * derives both from source and fails when a mutation route escapes either
 * layer or when an auth rule has no matching enforced route.
 */
import fs from 'fs';
import path from 'path';

const REPO = process.cwd();
const serverSource = fs.readFileSync(path.join(REPO, 'server.ts'), 'utf8');
const opSource = fs.readFileSync(path.join(REPO, 'src/server/operatorAuth.ts'), 'utf8');

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; failures.push(msg); console.log(`  ✗ ${msg}`); }
}

interface RegisteredRoute { method: string; path: string }
interface EnforcedRule {
  stopBlock: boolean;
  rate: boolean;
  permission: boolean;
  methods: string[] | null;
}
interface AuthRule { path: string; methods: string[] }

function registeredRoutes(): RegisteredRoute[] {
  return [...serverSource.matchAll(/app\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']/g)]
    .map((m) => ({ method: m[1].toUpperCase(), path: m[2] }));
}

function enforcedRules(): Map<string, EnforcedRule> {
  const start = serverSource.indexOf('const ENFORCED_ROUTES');
  const end = serverSource.indexOf('\n};', start);
  const block = serverSource.slice(start, end);
  const out = new Map<string, EnforcedRule>();
  for (const m of block.matchAll(/"([^"]+)":\s*\{([^}]*)\}/g)) {
    const body = m[2];
    const methodMatch = body.match(/methods:\s*\[([^\]]*)\]/);
    const methods = methodMatch
      ? [...methodMatch[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1].toUpperCase())
      : null;
    out.set(m[1], {
      stopBlock: /stopBlock:\s*true/.test(body),
      rate: /rate:\s*\{/.test(body),
      permission: /permission:\s*["']/.test(body),
      methods,
    });
  }
  return out;
}

function methodAuthRules(): AuthRule[] {
  const start = opSource.indexOf('const SENSITIVE_OPERATOR_METHOD_PATHS');
  const end = opSource.indexOf('];', start);
  const block = opSource.slice(start, end);
  return [...block.matchAll(/path:\s*'([^']+)',\s*methods:\s*\[([^\]]*)\]/g)].map((m) => ({
    path: m[1],
    methods: [...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1].toUpperCase()),
  }));
}

function staticAuthParts(): { prefixes: string[]; exact: string[] } {
  const start = opSource.indexOf('export function isSensitiveOperatorPath');
  const end = opSource.indexOf('export function isSensitiveOperatorRequest');
  const body = opSource.slice(start, end);
  return {
    prefixes: [...body.matchAll(/p\.startsWith\('([^']+)'\)/g)]
      .map((m) => m[1]).filter((p) => p !== '/api/'),
    exact: [...body.matchAll(/p === '([^']+)'/g)].map((m) => m[1]),
  };
}

function matchesPath(pattern: string, candidate: string): boolean {
  const a = pattern.split('/');
  const b = candidate.split('/');
  if (a.length !== b.length) return false;
  return a.every((part, i) => part.startsWith(':') || part === b[i]);
}

/** Exact registrations win over loose :param matching (e.g. /parse is not /:id). */
function routesForPath(routePath: string): RegisteredRoute[] {
  const exact = routes.filter((r) => r.path === routePath);
  return exact.length > 0 ? exact : routes.filter((r) => matchesPath(routePath, r.path));
}

// POST routes that are read-only by convention or operator-control routes
// with their own checks. Kept identical to the M4/H6 route accounting.
const readOnlyAllowed = new Set([
  '/api/location/geocode', '/api/research/search', '/api/research/fetch',
  '/api/browser/state', '/api/browser/tabs',
  '/api/fs/list', '/api/fs/inspect', '/api/fs/search', '/api/fs/read',
  '/api/app/discover', '/api/app/status',
  '/api/rollback/plan', '/api/rollback/approve', '/api/rollback/decline', '/api/rollback/pending',
  '/api/quarantine/list', '/api/quarantine/scan',
  '/api/chat', '/api/tts', '/api/audio/transcribe', '/api/maps/grounding',
  '/api/vision/analyze', '/api/vision/camera-analyze', '/api/screen/understand',
  '/api/safety/stop/activate', '/api/permissions/session',
  '/api/malwaredetect/assess', '/api/incidents/contain', '/api/vault/challenge/status',
]);
const operatorControlAllowed = new Set(['/api/permissions/session']);
const unauthenticatedActivation = new Set(['/api/safety/stop/activate']);

const routes = registeredRoutes();
const enforced = enforcedRules();
const authRules = methodAuthRules();
const staticAuth = staticAuthParts();
const mutations = routes.filter((r) => r.method !== 'GET');

console.log('\nA. Every mutation route has an enforcement or explicit exception');
for (const route of mutations) {
  const accounted = enforced.has(route.path)
    || readOnlyAllowed.has(route.path)
    || operatorControlAllowed.has(route.path)
    || unauthenticatedActivation.has(route.path);
  assert(accounted, `${route.method} ${route.path} is enforced or explicitly allowlisted`);
}

console.log('\nB. Every method-aware auth rule maps to a stop-blocked, rate-limited route');
assert(authRules.length > 0, 'method-aware auth table is present');
for (const rule of authRules) {
  assert(rule.methods.length > 0, `${rule.path} declares at least one method`);
  const target = enforced.get(rule.path);
  assert(!!target && target.stopBlock && target.rate, `${rule.path} is stop-blocked and rate-limited [enforcement]`);
  for (const method of rule.methods) {
    const registered = routesForPath(rule.path).some((r) => r.method === method);
    assert(registered, `${method} ${rule.path} is actually registered`);
    assert(!target?.methods || target.methods.includes(method), `${method} ${rule.path} matches the enforced method set`);
  }
}

console.log('\nC. Every enforced mutation without another authority has operator coverage');
const permissionGated = new Set([...enforced.entries()].filter(([, r]) => r.permission).map(([p]) => p));
const staticCovers = (p: string): boolean =>
  staticAuth.exact.includes(p) || staticAuth.prefixes.some((prefix) => p.startsWith(prefix));
const methodCovers = (p: string, method: string): boolean =>
  authRules.some((rule) => rule.methods.includes(method) && matchesPath(rule.path, p));

for (const [routePath, rule] of enforced) {
  const routeMethods = routesForPath(routePath)
    .filter((r) => r.method !== 'GET')
    .map((r) => r.method);
  for (const method of routeMethods) {
    const covered = staticCovers(routePath)
      || permissionGated.has(routePath)
      || readOnlyAllowed.has(routePath)
      || operatorControlAllowed.has(routePath)
      || unauthenticatedActivation.has(routePath)
      || methodCovers(routePath, method);
    assert(covered, `${method} ${routePath} has operator, permission, or explicit authorization coverage`);
  }
  if (routeMethods.length > 0 && rule.methods) {
    assert(
      routeMethods.every((m) => rule.methods!.includes(m)),
      `enforced methods for ${routePath} cover every registered mutation`
    );
  }
}

console.log('\nD. Stop activation contract stays consistent');
assert(
  !staticAuth.exact.includes('/api/safety/stop/activate'),
  'emergency-stop activation is not operator-token gated [source]'
);

console.log(`\n== ROUTE/AUTH CONSISTENCY: ${passed} passed, ${failed} failed ==`);
if (failed > 0) {
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
