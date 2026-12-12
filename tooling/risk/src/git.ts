import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ChangedFile, FileStatus, RuleContext } from './types.ts';

const execFileAsync = promisify(execFile);

async function git(repo: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repo, ...args], {
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new Error(`git ${args[0]} failed: ${(e.stderr || e.message).trim()}`, { cause: err });
  }
}

export interface Range {
  from: string;
  to: string;
}

const BAD_REV_START = /^[-^!:.]/;

/**
 * `<a>..<b>` with two plain revisions: no whitespace, no `...`, no extra `..`, and
 * nothing that starts like an option or a revision operator (`-`, `^`, `!`, `:`).
 */
export function parseRange(range: string): Range {
  const fail = () => new Error(`invalid range "${range}", expected <a>..<b>`);
  if (/\s/.test(range)) throw fail();
  const at = range.indexOf('..');
  if (at <= 0) throw fail();
  const from = range.slice(0, at);
  const to = range.slice(at + 2);
  if (to === '' || from.includes('..') || to.includes('..')) throw fail();
  if (BAD_REV_START.test(from) || BAD_REV_START.test(to) || from.endsWith('.') || to.endsWith('.')) throw fail();
  return { from, to };
}

const FULL_SHA = /^[0-9a-f]{40,64}$/;

async function resolve(repo: string, rev: string): Promise<string> {
  const sha = (await git(repo, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`])).trim();
  if (!FULL_SHA.test(sha)) throw new Error(`revision "${rev}" did not resolve to a commit id`);
  return sha;
}

/** Changed files between two revisions, with file modes. Renames are split into D + A. */
export async function changedFiles(repo: string, { from, to }: Range): Promise<ChangedFile[]> {
  const out = await git(repo, ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-abbrev', '--ignore-submodules=none', from, to, '--']);
  // Records: ":<oldmode> <newmode> <oldsha> <newsha> <status>" NUL path NUL
  const parts = out.split('\0');
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i]!;
    const path = parts[i + 1]!;
    const fields = header.replace(/^:/, '').split(' ');
    const [oldMode, newMode, , , status] = fields;
    const code = status?.charAt(0);
    const mapped: FileStatus | undefined = code === 'A' ? 'A' : code === 'D' ? 'D' : code === 'M' || code === 'T' ? 'M' : undefined;
    // Anything git reports that we can't map (U, X, ...) is surfaced as modified rather than dropped.
    files.push({ path, status: mapped ?? 'M', ...(oldMode ? { oldMode } : {}), ...(newMode ? { newMode } : {}) });
  }
  return files;
}

async function show(repo: string, rev: string, path: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repo, 'show', `${rev}:${path}`], { maxBuffer: 256 * 1024 * 1024 });
    return stdout;
  } catch {
    return undefined;
  }
}

export interface GitInput {
  ctx: Omit<RuleContext, 'planReader'>;
  getDiff: () => Promise<string>;
}

/** Resolve a range in `repo` into the data the rules and the escalator need. */
export async function loadRange(repo: string, rangeSpec: string): Promise<GitInput> {
  const range = parseRange(rangeSpec);
  await git(repo, ['rev-parse', '--git-dir']);
  const [from, to] = await Promise.all([resolve(repo, range.from), resolve(repo, range.to)]);
  const files = await changedFiles(repo, { from, to });
  return {
    ctx: { files, read: (side, path) => show(repo, side === 'before' ? from : to, path) },
    getDiff: () => git(repo, ['diff', '--no-color', '--no-ext-diff', '--ignore-submodules=none', from, to, '--']),
  };
}
