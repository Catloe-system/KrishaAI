/**
 * Deterministic fake OS identity provider for PowerShellWorker tests.
 * Fake spawn fixtures register pid -> creation token; the worker requires exact
 * identity provenance (no PID-only authorization).
 */
const identities = new Map<number, string>();

export function registerFakeIdentity(pid: number, token?: string): void {
  if (Number.isInteger(pid) && pid > 0) identities.set(pid, token ?? `FILETIME_${pid}`);
}

export function clearFakeIdentities(): void {
  identities.clear();
}

export function fakeIdentityProvider(pid: number): { pid: number; creationToken: string } | null {
  const token = identities.get(pid);
  return token ? { pid, creationToken: token } : null;
}
