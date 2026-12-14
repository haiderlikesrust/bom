/**
 * Named crash points used by the test suite (and by operators rehearsing a
 * recovery) to kill a script at an exact step. Enable with
 * FAILPOINT=name[,name] or programmatically via armFailpoint().
 */
const armed = new Set<string>(
  (process.env.FAILPOINT ?? "").split(",").map((s) => s.trim()).filter(Boolean),
);

export class FailpointError extends Error {
  constructor(public readonly point: string) {
    super(`failpoint hit: ${point}`);
  }
}

export function armFailpoint(name: string): void {
  armed.add(name);
}

export function disarmFailpoints(): void {
  armed.clear();
}

/** Throws once when the named failpoint is armed, then disarms it. */
export function failpoint(name: string): void {
  if (armed.delete(name)) throw new FailpointError(name);
}
