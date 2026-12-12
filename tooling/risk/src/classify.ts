import { rules } from './rules.ts';
import type { Escalator, Reason, Result, RuleContext } from './types.ts';

/** Default escalator: never escalates. */
export const noopEscalator: Escalator = async () => ({ escalate: false, reasons: [] });

export const DEFAULT_ESCALATOR_TIMEOUT_MS = 30_000;

export interface ClassifyOptions {
  /** Optional; omitted means `noopEscalator` behaviour. */
  escalator?: Escalator;
  /** Lazy: only called when the escalator is. */
  getDiff: () => Promise<string> | string;
  /** The escalator fails closed to high if it takes longer than this. Default 30 s. */
  escalatorTimeoutMs?: number;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

function withTimeout<T>(run: () => Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`escalator timed out after ${ms} ms`)), ms);
  });
  return Promise.race([Promise.resolve().then(run), timeout]).finally(() => clearTimeout(timer));
}

/**
 * Run the deterministic rules; if the result is low, give the escalator a
 * second look. Escalate-only: it can raise low to high and nothing else. It
 * gets a frozen deep copy, and fails closed (high) if it throws or times out.
 */
export async function classify(
  ctx: RuleContext,
  { escalator, getDiff, escalatorTimeoutMs = DEFAULT_ESCALATOR_TIMEOUT_MS }: ClassifyOptions,
): Promise<Result> {
  const reasons: Reason[] = [];
  for (const rule of rules) reasons.push(...(await rule(ctx)));
  const deterministic: Result = { level: reasons.length > 0 ? 'high' : 'low', reasons };
  // No escalator configured is the same as the no-op one, minus computing the diff for nothing.
  if (deterministic.level === 'high' || escalator === undefined) return deterministic;

  try {
    const input = deepFreeze(
      structuredClone({ diff: await getDiff(), files: ctx.files.map((f) => f.path), deterministic }),
    );
    const verdict = await withTimeout(() => escalator(input), escalatorTimeoutMs);
    if (verdict?.escalate !== true) return deterministic;
    const extra: Reason[] = (Array.isArray(verdict.reasons) ? verdict.reasons : []).map((r) => ({
      rule: String(r?.rule ?? 'escalator'),
      file: String(r?.file ?? '*'),
      detail: String(r?.detail ?? ''),
    }));
    return {
      level: 'high',
      reasons: extra.length > 0 ? extra : [{ rule: 'escalator', file: '*', detail: 'escalator raised the risk level without a reason' }],
    };
  } catch (err) {
    // Fail closed: an escalator we can't trust to answer is a reason to stop and look.
    return {
      level: 'high',
      reasons: [{ rule: 'escalator-error', file: '*', detail: `escalator failed: ${err instanceof Error ? err.message : String(err)}` }],
    };
  }
}
