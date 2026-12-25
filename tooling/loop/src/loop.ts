#!/usr/bin/env node
// Orchestrator bookkeeping, one call per step, so the Opus driver doesn't spend a
// 250k-context turn on each bd/git/wt/mq command. Node 24, no deps. One JSON line out.
//
//   loop.ts preflight               cwd is the main worktree root, on main, agents present
//   loop.ts docs-check <branch> [sha]  docs-only check; with sha: head unchanged since the owner's OK
//   loop.ts push-mark               current push.log size; take it right before `mq run`
//   loop.ts await-push <mark> <n> [seconds]  block (default 120 s) until n pushes after mark have their [exit N] lines
//   loop.ts land <bead> <sha>       bd close + wt remove after mq merged
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const AGENTS = ['implementer', 'reviewer', 'security-reviewer'] as const;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA = /^[0-9a-f]{7,40}$/;

type Json = Record<string, unknown>;

const sh = (cmd: string, args: string[], cwd?: string) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Every `[<iso time>] git push ...` header in push.log is followed by an `[exit N]` line once that push ends. */
export function pushState(log: string): { settled: boolean; pending: number; exits: number[] } {
  const lines = log.split('\n');
  const headers = lines.filter((l) => /^\[\d{4}-\d\d-\d\dT[^\]]*\]\s/.test(l)).length;
  const exits = lines
    .map((l) => /^\[exit (\d+)\]$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]));
  return { settled: exits.length >= headers, pending: Math.max(0, headers - exits.length), exits };
}

/** Why the orchestrator must not start from `cwd`, or null when it may. */
export function preflightProblem(cwd: string): string | null {
  let top: string;
  try {
    top = sh('git', ['rev-parse', '--show-toplevel'], cwd);
  } catch {
    return `cwd ${cwd} is not in a git repo: start the loop with tooling/loop/drive.sh`;
  }
  if (resolve(top) !== resolve(cwd)) {
    return `cwd ${cwd} is not the repo root ${top}, so .claude/agents and settings are not loaded: restart with tooling/loop/drive.sh`;
  }
  const common = resolve(cwd, sh('git', ['rev-parse', '--git-common-dir'], cwd));
  const gitDir = resolve(cwd, sh('git', ['rev-parse', '--git-dir'], cwd));
  if (common !== gitDir) return 'this is a linked worktree; the orchestrator runs in the main worktree';
  const branch = sh('git', ['branch', '--show-current'], cwd);
  if (branch !== 'main') return `main worktree is on ${branch || '(detached)'}, not main`;
  const missing = AGENTS.filter((a) => !existsSync(join(top, '.claude', 'agents', `${a}.md`)));
  if (missing.length) return `missing agent definitions: ${missing.join(', ')}`;
  return null;
}

export function preflight(cwd: string): Json {
  const problem = preflightProblem(cwd);
  if (problem) return { ok: false, error: problem };
  return {
    ok: true,
    root: cwd,
    agents: AGENTS,
    reminder: 'Spawn only subagent_type implementer | reviewer | security-reviewer, no model override. If the Agent tool does not list them, stop.',
  };
}

const logPath = (cwd: string) => join(resolve(cwd, sh('git', ['rev-parse', '--git-common-dir'], cwd)), 'mq', 'push.log');

/** Byte size of push.log now; await-push only looks at what was written after it. */
export function pushMark(cwd: string): Json {
  const log = logPath(cwd);
  return { ok: true, mark: existsSync(log) ? statSync(log).size : 0 };
}

/** Strip credentials from URLs (https://user:token@host) before a log line reaches a prompt. */
export const redact = (line: string) => line.replace(/:\/\/[^@/\s]+@/g, '://<redacted>@');

export async function awaitPush(cwd: string, mark: number, expected: number, seconds: number, pollMs = 3000): Promise<Json> {
  const log = logPath(cwd);
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const all = existsSync(log) ? readFileSync(log) : Buffer.alloc(0);
    // A rotated (smaller) log restarts from 0.
    const text = all.subarray(all.length >= mark ? mark : 0).toString('utf8');
    const st = pushState(text);
    const headers = st.exits.length + st.pending;
    if (st.settled && headers >= expected) {
      // No remote, or nothing was pushed (pushCommand ""): report the local state only.
      const remotes = sh('git', ['remote'], cwd).split('\n');
      if (!remotes.includes('origin')) return { ok: expected === 0, unpushed: null, last_exit: null, tail: [], note: 'no origin remote' };
      sh('git', ['fetch', '-q', 'origin'], cwd);
      const unpushed = sh('git', ['rev-list', 'origin/main..main'], cwd).split('\n').filter(Boolean).length;
      return { ok: unpushed === 0, unpushed, last_exit: st.exits.at(-1) ?? null, tail: text.trim().split('\n').slice(-6).map(redact) };
    }
    if (Date.now() > deadline) return { ok: false, error: 'push still running (or never started) after timeout: tell the owner', pending: st.pending, seen: headers, expected };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * Docs-only check for a branch with no bead. Without `sha`: classify it and return the head the owner's OK
 * must name. With `sha`: the head must still be that sha. "Docs-only" is judged on what the merge would
 * actually change on main (`git merge-tree`, so criss-cross history can't hide a code change behind one
 * merge base): only regular files under `docs/`, printable-ASCII paths, no `.git*` path segment in any case.
 * mq then lands exactly that sha (`mq enqueue <branch> --sha <sha>`).
 */
export function docsCheck(cwd: string, branch: string, sha?: string): Json {
  if (!BRANCH.test(branch) || branch.includes('..') || branch.includes('//') || branch.endsWith('/') || branch.endsWith('.lock')) {
    return { ok: false, error: `bad branch: ${branch}` };
  }
  if (sha !== undefined && !FULL_SHA.test(sha)) return { ok: false, error: 'sha must be the full 40-hex head sha the OK named' };
  let head: string;
  try {
    head = sh('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`], cwd);
  } catch {
    return { ok: false, error: `no local branch ${branch}` };
  }
  if (sha !== undefined && head !== sha) {
    return { ok: false, head_sha: head, error: `${branch} moved since the OK (${sha} -> ${head}): treat it as a code branch, review it, tell the owner` };
  }
  const mainSha = sh('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/heads/main^{commit}'], cwd);
  const git = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  let tree: string;
  try {
    tree = git(['merge-tree', '--write-tree', '-z', '--no-messages', '--end-of-options', mainSha, head]).split('\0')[0]!;
  } catch {
    return { ok: false, head_sha: head, error: 'does not merge cleanly into main: treat it as a code branch' };
  }
  // --raw -z: ":<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0" per entry. Not through sh():
  // its trim() would turn a root-level ' docs/x' into 'docs/x'.
  const raw = git(['diff-tree', '-r', '--raw', '--no-renames', '--no-relative', '-z', '--end-of-options', mainSha, tree]).split('\0');
  const files: string[] = [];
  const nonDocs: string[] = [];
  const REGULAR = new Set(['000000', '100644', '100755']);
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [oldMode, newMode] = raw[i]!.slice(1).split(' ');
    const path = raw[i + 1]!;
    files.push(path);
    // A case-insensitive filesystem (macOS) reads .GitAttributes as .gitattributes, and HFS ignores some
    // Unicode code points, so: printable ASCII only, and no segment that case-folds to `.git*`.
    const control = path.split('/').some((seg) => seg.toLowerCase().startsWith('.git'));
    if (!path.startsWith('docs/') || !/^[\x20-\x7e]+$/.test(path) || control || !REGULAR.has(oldMode!) || !REGULAR.has(newMode!)) nonDocs.push(path);
  }
  if (files.length === 0) return { ok: false, head_sha: head, files: 0, error: 'merging changes nothing on main: nothing to land' };
  if (nonDocs.length) return { ok: false, head_sha: head, files: files.length, non_docs: nonDocs.slice(0, 20), error: 'not docs-only: treat it as a code branch' };
  return { ok: true, head_sha: head, files: files.length };
}

export function land(cwd: string, bead: string, sha: string): Json {
  if (!SAFE_ID.test(bead) || bead.includes('..')) return { ok: false, error: `bad bead id: ${bead}` };
  if (!SHA.test(sha)) return { ok: false, error: `bad sha: ${sha}` };
  try {
    sh('git', ['merge-base', '--is-ancestor', '--end-of-options', sha, 'refs/heads/main'], cwd);
  } catch {
    return { ok: false, error: `${sha} is not on main: nothing to land` };
  }
  // mq merges with --no-ff, so a landed branch head is on main; a branch that never landed is not.
  try {
    sh('git', ['rev-parse', '--verify', '--quiet', `refs/heads/t/${bead}`], cwd);
    try {
      sh('git', ['merge-base', '--is-ancestor', `refs/heads/t/${bead}`, 'refs/heads/main'], cwd);
    } catch {
      return { ok: false, error: `t/${bead} has commits not on main: it did not land` };
    }
  } catch {
    // no local branch left (already removed): the sha check above is all there is
  }
  sh('bd', ['close', bead, '-r', sha], cwd);
  let removed = true;
  try {
    sh('wt', ['remove', `t/${bead}`], cwd);
  } catch {
    removed = false;
  }
  return { ok: true, bead, closed: sha, worktree_removed: removed };
}

function isEntry(): boolean {
  try {
    return !!process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  const cwd = process.cwd();
  let out: Json;
  try {
    if (cmd === 'preflight') out = preflight(cwd);
    else if (cmd === 'push-mark') out = pushMark(cwd);
    else if (cmd === 'await-push') {
      const [mark, n, secs] = args.map(Number);
      out = Number.isInteger(mark) && mark! >= 0 && Number.isInteger(n) && n! >= 0
        ? await awaitPush(cwd, mark!, n!, secs! > 0 ? Math.min(secs!, 600) : 120)
        : { ok: false, error: 'usage: await-push <mark from push-mark> <merged count> [seconds]' };
    }
    else if (cmd === 'docs-check')
      out = args.length === 1 || args.length === 2 ? docsCheck(cwd, args[0]!, args[1]) : { ok: false, error: 'usage: docs-check <branch> [<sha the OK named>]' };
    else if (cmd === 'land') out = args.length === 2 ? land(cwd, args[0]!, args[1]!) : { ok: false, error: 'usage: land <bead> <sha>' };
    else out = { ok: false, error: `unknown command ${cmd ?? ''}: preflight | push-mark | await-push <mark> <n> [seconds] | docs-check <branch> [sha] | land <bead> <sha>` };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    out = { ok: false, error: redact(String(e.stderr || e.message || err).trim()) };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return out.ok ? 0 : 1;
}

if (isEntry()) process.exit(await main(process.argv.slice(2)));
