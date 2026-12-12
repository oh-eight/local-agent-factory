import { describe, expect, it, vi } from 'vitest';
import { classify, noopEscalator } from '../src/classify.ts';
import type { Escalator } from '../src/types.ts';
import { makeContext } from './helpers.ts';

const low = () => makeContext([{ path: 'products/cite/engine/src/a.ts', before: 'a', after: 'b' }]);
const high = () => makeContext([{ path: 'ops/secrets/prod.yaml', before: 'a', after: 'b' }]);
const diff = () => 'diff --git a/x b/x';

const llmLeak: Escalator = async () => ({
  escalate: true,
  reasons: [{ rule: 'llm', file: 'products/cite/engine/src/a.ts', detail: 'looks like a data leak' }],
});
const llmMeh: Escalator = async () => ({
  escalate: false,
  reasons: [{ rule: 'llm', file: 'x', detail: 'meh' }],
});
const llmDown: Escalator = async () => {
  throw new Error('llm down');
};

describe('classify', () => {
  it('is low with no reasons for an ordinary change', async () => {
    expect(await classify(low(), { getDiff: diff })).toEqual({ level: 'low', reasons: [] });
  });

  it('is low for an empty change set', async () => {
    expect(await classify(makeContext([]), { getDiff: diff })).toEqual({ level: 'low', reasons: [] });
  });

  it('is high with every triggered reason', async () => {
    const ctx = makeContext([
      { path: 'ops/secrets/prod.yaml', before: 'a', after: 'b' },
      { path: 'packages/platform/auth/x.ts', before: 'a', after: 'b' },
    ]);
    const result = await classify(ctx, { getDiff: diff });
    expect(result.level).toBe('high');
    expect(result.reasons.map((r) => r.rule).toSorted()).toEqual(['platform-auth-billing', 'secrets']);
  });

  it('includes guardrails in the rule list', async () => {
    const result = await classify(makeContext([{ path: 'tooling/mq/go.mod', before: 'a', after: 'b' }]), { getDiff: diff });
    expect(result.level).toBe('high');
    expect(result.reasons.map((r) => r.rule)).toEqual(['guardrails']);
  });

  it('defaults to a no-op escalator', async () => {
    expect(await noopEscalator({ diff: '', files: [], deterministic: { level: 'low', reasons: [] } })).toEqual({
      escalate: false,
      reasons: [],
    });
  });
});

describe('escalate-only combination', () => {
  it('passes diff, files and the deterministic result to the escalator when low', async () => {
    const escalator = vi.fn<Escalator>(async () => ({ escalate: false, reasons: [] }));
    await classify(low(), { escalator, getDiff: diff });
    expect(escalator).toHaveBeenCalledTimes(1);
    expect(escalator).toHaveBeenCalledWith({
      diff: diff(),
      files: ['products/cite/engine/src/a.ts'],
      deterministic: { level: 'low', reasons: [] },
    });
  });

  it('raises low to high when the escalator says yes, appending its reasons', async () => {
    const result = await classify(low(), { escalator: llmLeak, getDiff: diff });
    expect(result.level).toBe('high');
    expect(result.reasons).toEqual([
      { rule: 'llm', file: 'products/cite/engine/src/a.ts', detail: 'looks like a data leak' },
    ]);
  });

  it('adds a generic reason when the escalator escalates without one', async () => {
    const result = await classify(low(), { escalator: async () => ({ escalate: true, reasons: [] }), getDiff: diff });
    expect(result.level).toBe('high');
    expect(result.reasons).toHaveLength(1);
    expect(result.reasons[0]?.rule).toBe('escalator');
  });

  it('keeps low when the escalator says no, ignoring any reasons it returns', async () => {
    expect(await classify(low(), { escalator: llmMeh, getDiff: diff })).toEqual({ level: 'low', reasons: [] });
  });

  it('never lowers a high result, even if the escalator would say no (and never calls it)', async () => {
    const escalator = vi.fn<Escalator>(async () => ({ escalate: false, reasons: [] }));
    const baseline = await classify(high(), { getDiff: diff });
    const result = await classify(high(), { escalator, getDiff: diff });
    expect(result.level).toBe('high');
    expect(result).toEqual(baseline);
    expect(escalator).not.toHaveBeenCalled();
  });

  it('does not compute the diff when it is not needed', async () => {
    const getDiff = vi.fn(diff);
    await classify(high(), { escalator: async () => ({ escalate: false, reasons: [] }), getDiff });
    await classify(low(), { getDiff });
    expect(getDiff).not.toHaveBeenCalled();
  });

  it('fails closed (high) when the escalator throws', async () => {
    const result = await classify(low(), { escalator: llmDown, getDiff: diff });
    expect(result.level).toBe('high');
    expect(result.reasons[0]).toMatchObject({ rule: 'escalator-error' });
    expect(result.reasons[0]?.detail).toMatch(/llm down/);
  });

  it('property: result level is never lower than the deterministic level', async () => {
    const escalators: Escalator[] = [
      async () => ({ escalate: false, reasons: [] }),
      async () => ({ escalate: true, reasons: [] }),
      async () => {
        throw new Error('x');
      },
    ];
    for (const ctx of [low, high]) {
      for (const escalator of escalators) {
        const det = await classify(ctx(), { getDiff: diff });
        const combined = await classify(ctx(), { escalator, getDiff: diff });
        if (det.level === 'high') expect(combined.level).toBe('high');
        expect(combined.reasons).toEqual(expect.arrayContaining(det.reasons));
      }
    }
  });
});
