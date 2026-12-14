#!/usr/bin/env node
// review-prep: everything the orchestrator needs before spawning a reviewer, in one call.
// Ownership check, full diff, round delta diff, risk level, worktree path, head sha.
// Prints one JSON line so the orchestrator's context grows by ~300 tokens, not five tool results.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Exit 0: ready for a reviewer. 1: owns_breach non-empty. 2: bad input or a failed git/bd/classifier call (JSON {ok:false,error}).
const USAGE = 'usage: review-prep --bead <id> --branch <b> --round <n> [--prev <sha, round 2+>] [--owns <glob,glob>] [--repo <path>] [--base main] [--no-risk]';

type Out = {
  bead: string;
  branch: string;
  head_sha: string;
  worktree: string | null;
  round: number;
  diff: string;
  delta_diff: string | null;
  files: number;
  owns: string[];
  owns_source: 'bead' | 'flag';
  owns_breach: string[];
  risk: unknown;
};

const RISK_CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'risk', 'src', 'cli.ts');
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

export function checkInputs(bead: string, branch: string, base: string): void {
  if (!SAFE_ID.test(bead) || bead.includes('..')) throw new Error(`bad bead id: ${bead}`);
  for (const ref of [branch, base]) if (!SAFE_REF.test(ref) || ref.includes('..')) throw new Error(`bad ref: ${ref}`);
}

const git = (repo: string, args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** Standard glob: `*` and `?` stay inside one path segment, only `**` crosses `/`. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        while (glob[i + 1] === '*') i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?'; // `**/` matches zero or more directories
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end < 0) re += '\\{';
      else {
        re += `(?:${glob.slice(i + 1, end).split(',').map((alt) => globToRegExp(alt).source.slice(1, -1)).join('|')})`;
        i = end;
      }
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Split a comma list of globs, keeping commas inside `{a,b}` braces. */
export function splitGlobs(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of s) {
    if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((g) => g.trim()).filter(Boolean);
}

export function ownsBreach(files: string[], owns: string[]): string[] {
  const res = owns.map(globToRegExp);
  return files.filter((f) => !res.some((r) => r.test(f)));
}

function ownsFromBead(repo: string, bead: string): string[] {
  const raw = execFileSync('bd', ['show', bead, '--json'], { cwd: repo, encoding: 'utf8' });
  const parsed = JSON.parse(raw) as unknown;
  const b = (Array.isArray(parsed) ? parsed[0] : parsed) as { metadata?: { owns?: string[] }; design?: string };
  if (b.metadata?.owns?.length) return b.metadata.owns;
  const m = /owns:\s*([^\n]+)/i.exec(b.design ?? '');
  return m ? splitGlobs(m[1]!) : [];
}

function worktreeOf(repo: string, branch: string): string | null {
  let path: string | null = null;
  for (const line of git(repo, ['worktree', 'list', '--porcelain']).split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice(9);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

/** The rounds file must be an array of full SHAs; anything else fails closed. */
export function readHeads(text: string): string[] {
  const v = JSON.parse(text) as unknown;
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x))) {
    throw new Error('rounds file is not a list of full SHAs: delete it and review the whole diff');
  }
  return v as string[];
}

function isAncestor(repo: string, a: string, b: string): boolean {
  try {
    git(repo, ['merge-base', '--is-ancestor', '--end-of-options', a, b]);
    return true;
  } catch {
    return false;
  }
}

export function prep(opts: { repo: string; bead: string; branch: string; base: string; owns?: string[]; risk: boolean; round?: number; prev?: string }): Out {
  const { repo, bead, branch, base } = opts;
  checkInputs(bead, branch, base);
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const mainRoot = join(common, '..');
  const scratch = join(mainRoot, '.worktrees', '.scratch');
  mkdirSync(scratch, { recursive: true });
  const head = git(repo, ['rev-parse', '--verify', '--end-of-options', `${branch}^{commit}`]).trim();
  // --no-renames: a rename must list its source path too, or moving an unowned file into owned territory passes.
  const files = git(repo, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', '--end-of-options', `${base}...${branch}`, '--'])
    .split('\0')
    .filter(Boolean);
  const owns = opts.owns ?? ownsFromBead(repo, bead);
  const diff = join(scratch, `${bead}.diff`);
  writeFileSync(diff, git(repo, ['diff', '--text', '--no-textconv', '--no-ext-diff', '--end-of-options', `${base}...${branch}`, '--']));
  const breach = owns.length ? ownsBreach(files, owns) : files;
  // Round state: the heads a reviewer was actually given. A head is recorded only when this prep can
  // go to a reviewer (no ownership breach), so a bounced-for-breach head never becomes a delta base.
  const stateFile = join(scratch, `${bead}.rounds.json`);
  const heads = existsSync(stateFile) ? readHeads(readFileSync(stateFile, 'utf8')) : [];
  const isNew = heads[heads.length - 1] !== head;
  const round = isNew ? heads.length + 1 : heads.length;
  const prevReviewed = isNew ? heads[heads.length - 1] : heads[heads.length - 2];
  // The orchestrator counts rounds from its own bounces. A rounds file that disagrees was written by
  // someone else (an implementer running review-prep on a head it wants skipped): fail closed.
  if (opts.round !== undefined && round !== opts.round) {
    throw new Error(
      `round mismatch: rounds file says ${round}, orchestrator expects ${opts.round}; delete ${stateFile} so the reviewer reads the whole diff, and tell the owner`,
    );
  }
  // From round 2 the orchestrator names the head its last reviewer saw. That, not the rounds file,
  // is the delta base; a file that disagrees was edited by someone else.
  if (opts.round !== undefined && opts.round > 1) {
    if (!opts.prev || !/^[0-9a-f]{40}$/.test(opts.prev)) throw new Error('round 2+ needs --prev <full sha the last reviewer saw>');
    if (prevReviewed !== opts.prev) {
      throw new Error(`rounds file disagrees with --prev; delete ${stateFile} so the reviewer reads the whole diff, and tell the owner`);
    }
  }
  if (isNew && breach.length === 0) {
    heads.push(head);
    writeFileSync(stateFile, JSON.stringify(heads));
  }
  let delta: string | null = null;
  // The previous head must be in this head's history (rework merges main, never rewrites); otherwise
  // the rounds file is stale or tampered with and the reviewer reads the whole diff instead.
  const prevOk = !!prevReviewed && isAncestor(repo, prevReviewed, head);
  if (round > 1 && prevOk && breach.length === 0) {
    delta = join(scratch, `${bead}-r${round}.diff`);
    // Limited to the branch's own files: a rework `git merge main` would otherwise drag main's changes in.
    writeFileSync(delta, git(repo, ['diff', '--text', '--no-textconv', '--no-ext-diff', '--no-renames', '--end-of-options', `${prevReviewed}..${head}`, '--', ...files.map((f) => `:(literal)${f}`)]));
  }
  let risk: unknown = null;
  if (opts.risk) {
    try {
      risk = JSON.parse(
        execFileSync(process.execPath, [RISK_CLI, '--repo', repo, '--range', `${base}..${branch}`, '--json'], {
          encoding: 'utf8',
        }),
      );
    } catch (err) {
      risk = { level: 'high', reasons: [`classifier failed: ${(err as Error).message.split('\n')[0]}`] };
    }
  }
  return {
    bead,
    branch,
    head_sha: head,
    worktree: worktreeOf(repo, branch),
    round,
    diff,
    delta_diff: delta,
    files: files.length,
    owns,
    owns_source: opts.owns ? 'flag' : 'bead',
    owns_breach: breach,
    risk,
  };
}

function main(argv: string[]): number {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        bead: { type: 'string' },
        branch: { type: 'string' },
        owns: { type: 'string' },
        repo: { type: 'string' },
        base: { type: 'string', default: 'main' },
        'no-risk': { type: 'boolean', default: false },
        round: { type: 'string' },
        prev: { type: 'string' },
      },
      strict: true,
    }));
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: `${(err as Error).message}; ${USAGE}` })}\n`);
    return 2;
  }
  const round = Number(values.round);
  if (!values.bead || !values.branch || !Number.isInteger(round) || round < 1) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: USAGE })}\n`);
    return 2;
  }
  let out: Out;
  try {
    out = prep({
      repo: values.repo ?? process.cwd(),
      bead: values.bead,
      branch: values.branch,
      base: values.base!,
      owns: values.owns ? splitGlobs(values.owns) : undefined,
      risk: !values['no-risk'],
      round,
      prev: values.prev,
    });
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    process.stdout.write(`${JSON.stringify({ ok: false, error: String(e.stderr || e.message || err).trim().split('\n')[0] })}\n`);
    return 2;
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return out.owns_breach.length ? 1 : 0;
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) process.exit(main(process.argv.slice(2)));
