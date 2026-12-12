import type { RuleContext } from './types.ts';

/** `read` that turns a throw into `undefined`, so callers can fail closed on both. */
export async function readSafe(read: RuleContext['read'], side: 'before' | 'after', path: string): Promise<string | undefined> {
  try {
    return await read(side, path);
  } catch {
    return undefined;
  }
}

/** Stable JSON-ish string with sorted keys, for order-independent comparison. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
