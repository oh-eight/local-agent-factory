#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { classify } from './classify.ts';
import { loadRange } from './git.ts';
import { unwiredPlanReader } from './rules.ts';
import type { Result } from './types.ts';

const USAGE = 'usage: risk --range <a>..<b> [--json] [--repo <path>]';

async function main(argv: string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        range: { type: 'string' },
        json: { type: 'boolean', default: false },
        repo: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    process.stderr.write(`risk: ${(err as Error).message}\n${USAGE}\n`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!values.range) {
    process.stderr.write(`risk: --range is required\n${USAGE}\n`);
    return 2;
  }

  try {
    const { ctx, getDiff } = await loadRange(values.repo ?? process.cwd(), values.range);
    // The escalator (LLM layer) is undecided; the default no-op applies.
    const result = await classify({ ...ctx, planReader: unwiredPlanReader }, { getDiff });
    process.stdout.write(`${JSON.stringify(result, null, values.json ? undefined : 2)}\n`);
    return 0;
  } catch (err) {
    // Fail closed: a caller reading stdout alone must see high, not an empty result.
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`risk: ${detail}\n`);
    const result: Result = { level: 'high', reasons: [{ rule: 'classifier-error', file: '*', detail }] };
    process.stdout.write(`${JSON.stringify(result, null, values.json ? undefined : 2)}\n`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
