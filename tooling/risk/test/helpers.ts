import type { ChangedFile, FileStatus, PlanReader, RuleContext } from '../src/types.ts';

export interface FakeChange {
  path: string;
  status?: FileStatus;
  before?: string;
  after?: string;
  oldMode?: string;
  newMode?: string;
  /** Make `read` throw for this path. */
  readThrows?: boolean;
}

/** Build an in-memory RuleContext from fixture changes (no git). */
export function makeContext(changes: FakeChange[], planReader?: PlanReader): RuleContext {
  const files: ChangedFile[] = changes.map((c) => ({
    path: c.path,
    status: c.status ?? (c.before === undefined ? 'A' : c.after === undefined ? 'D' : 'M'),
    ...(c.oldMode ? { oldMode: c.oldMode } : {}),
    ...(c.newMode ? { newMode: c.newMode } : {}),
  }));
  const byPath = new Map(changes.map((c) => [c.path, c]));
  return {
    files,
    read: async (side, path) => {
      const c = byPath.get(path);
      if (c?.readThrows) throw new Error('read failed');
      return c?.[side];
    },
    planReader: planReader ?? (async () => ({ destructive: true, detail: 'tofu plan not wired' })),
  };
}

export function pkg(deps: Record<string, string>, section = 'dependencies'): string {
  return JSON.stringify({ name: 'x', [section]: deps }, null, 2);
}
