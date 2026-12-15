import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { awaitPush, land, preflightProblem, pushMark, pushState, redact } from '../src/loop.ts';

const LOOP = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'loop.ts');
const DRIVE = join(dirname(fileURLToPath(import.meta.url)), '..', 'drive.sh');

let base: string;
let repo: string;
let remote: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'loop-')));
  remote = join(base, 'remote.git');
  repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'config', 'user.name', 't');
  mkdirSync(join(repo, '.claude', 'agents'), { recursive: true });
  for (const a of ['implementer', 'reviewer', 'security-reviewer']) writeFileSync(join(repo, '.claude', 'agents', `${a}.md`), a);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('pushState', () => {
  it('settled only when every push header has its exit line', () => {
    const one = '[2026-12-13T08:22:54Z] git push origin main\nTo github.com:x/y.git\n';
    expect(pushState('')).toEqual({ settled: true, pending: 0, exits: [] });
    expect(pushState(one)).toMatchObject({ settled: false, pending: 1 });
    expect(pushState(`${one}[exit 0]\n\n${one}`)).toMatchObject({ settled: false, pending: 1, exits: [0] });
    expect(pushState(`${one}[exit 0]\n\n${one}[exit 1]\n`)).toEqual({ settled: true, pending: 0, exits: [0, 1] });
  });
});

describe('preflight', () => {
  it('passes at the main worktree root on main', () => {
    expect(preflightProblem(repo)).toBeNull();
  });
  it('fails from a parent directory, which never loads .claude/agents', () => {
    expect(preflightProblem(base)).toMatch(/not in a git repo/);
    mkdirSync(join(repo, 'sub'), { recursive: true });
    expect(preflightProblem(join(repo, 'sub'))).toMatch(/not the repo root/);
  });
  it('fails in a linked worktree and off main', () => {
    git(repo, 'worktree', 'add', '-q', '-b', 't/x', join(base, 'wt-x'));
    expect(preflightProblem(join(base, 'wt-x'))).toMatch(/linked worktree/);
    git(repo, 'checkout', '-q', '-b', 'side');
    expect(preflightProblem(repo)).toMatch(/not main/);
    git(repo, 'checkout', '-q', 'main');
  });
  it('fails when an agent definition is missing', () => {
    rmSync(join(repo, '.claude', 'agents', 'reviewer.md'));
    expect(preflightProblem(repo)).toMatch(/missing agent definitions: reviewer/);
    writeFileSync(join(repo, '.claude', 'agents', 'reviewer.md'), 'reviewer');
  });
  it('drive.sh starts claude only after a passing preflight, from the main worktree root', () => {
    // A copy of drive.sh + loop.ts inside the temp repo, and a stub `claude` that records its cwd and args.
    const bin = join(base, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "claude cwd=$(pwd) args=$*"\n', { mode: 0o755 });
    mkdirSync(join(repo, 'tooling', 'loop', 'src'), { recursive: true });
    copyFileSync(DRIVE, join(repo, 'tooling', 'loop', 'drive.sh'));
    copyFileSync(LOOP, join(repo, 'tooling', 'loop', 'src', 'loop.ts'));
    const env = { ...process.env, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` };
    const ok = spawnSync('sh', [join(repo, 'tooling', 'loop', 'drive.sh'), '--resume'], { cwd: base, env, encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(`claude cwd=${repo} args=--agent orchestrator --resume`);
    git(repo, 'checkout', '-q', '-b', 'off-main');
    const bad = spawnSync('sh', [join(repo, 'tooling', 'loop', 'drive.sh')], { cwd: base, env, encoding: 'utf8' });
    expect(bad.status).not.toBe(0);
    expect(bad.stdout).not.toContain('claude cwd=');
    expect(bad.stdout).toContain('not main');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'branch', '-q', '-D', 'off-main');
    rmSync(join(repo, 'tooling'), { recursive: true, force: true });
  });
});

describe('await-push', () => {
  const log = () => join(repo, '.git', 'mq', 'push.log');
  const PUSH = '[2026-12-13T08:22:54Z] git push origin main\n';
  it('reports unpushed commits once the pushes after the mark have settled', async () => {
    mkdirSync(join(repo, '.git', 'mq'), { recursive: true });
    writeFileSync(log(), `${PUSH}[exit 0]\n`);
    expect(await awaitPush(repo, 0, 1, 5, 10)).toMatchObject({ ok: true, unpushed: 0, last_exit: 0 });
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'local only');
    expect(await awaitPush(repo, 0, 1, 5, 10)).toMatchObject({ ok: false, unpushed: 1 });
    git(repo, 'push', '-q', 'origin', 'main');
  });
  it('ignores an old settled push before the mark and waits for the new one', async () => {
    writeFileSync(log(), `${PUSH}[exit 0]\n`);
    const { mark } = pushMark(repo) as { mark: number };
    setTimeout(() => appendFileSync(log(), `${PUSH}`), 60);
    setTimeout(() => appendFileSync(log(), '[exit 0]\n'), 120);
    expect(await awaitPush(repo, mark, 1, 5, 20)).toMatchObject({ ok: true, unpushed: 0 });
    const m2 = (pushMark(repo) as { mark: number }).mark;
    expect(await awaitPush(repo, m2, 1, 0.05, 10)).toMatchObject({ ok: false, seen: 0, expected: 1 });
    appendFileSync(log(), PUSH);
    expect(await awaitPush(repo, m2, 1, 0.05, 10)).toMatchObject({ ok: false, pending: 1 });
  });
  it('without an origin remote, reports ok only when nothing was expected to push', async () => {
    const local = join(base, 'no-remote');
    execFileSync('git', ['init', '-q', '-b', 'main', local]);
    mkdirSync(join(local, '.git', 'mq'), { recursive: true });
    writeFileSync(join(local, '.git', 'mq', 'push.log'), `${PUSH}[exit 0]\n`);
    expect(await awaitPush(local, 0, 1, 5, 10)).toMatchObject({ ok: false, unpushed: null, note: 'no origin remote' });
    expect(await awaitPush(local, 0, 0, 5, 10)).toMatchObject({ ok: true, note: 'no origin remote' });
  });
  it('CLI runs through a symlinked path with a space', () => {
    const link = join(base, 'lp link');
    mkdirSync(link);
    symlinkSync(dirname(dirname(LOOP)), join(link, 'loop'));
    const r = spawnSync('node', [join(link, 'loop', 'src', 'loop.ts'), 'push-mark'], { cwd: repo, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: true });
  });
  it('redacts URL credentials in the returned tail', () => {
    expect(redact('fatal: https://bot:ghp_secret@github.com/x/y.git')).toBe('fatal: https://<redacted>@github.com/x/y.git');
  });
});

describe('land', () => {
  it('refuses bad ids and shas before touching bd', () => {
    expect(land(repo, '../x', 'abcdef1')).toMatchObject({ ok: false, error: expect.stringMatching(/bad bead/) });
    expect(land(repo, 'ex-x.1', '--force')).toMatchObject({ ok: false, error: expect.stringMatching(/bad sha/) });
  });
  it('closes the bead and removes the worktree only for a sha on main', () => {
    const bin = join(base, 'stubs');
    const calls = join(base, 'calls.txt');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'bd'), `#!/bin/sh\necho "bd $*" >> ${calls}\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'wt'), `#!/bin/sh\necho "wt $*" >> ${calls}\nexit 1\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      git(repo, 'checkout', '-q', '-b', 'side-only');
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'not merged');
      const sideSha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '-q', 'main');
      expect(land(repo, 'ex-x.1', sideSha)).toMatchObject({ ok: false, error: expect.stringMatching(/not on main/) });
      expect(existsSync(calls)).toBe(false);
      const mainSha = git(repo, 'rev-parse', 'main');
      expect(land(repo, 'ex-x.1', mainSha)).toEqual({ ok: true, bead: 'ex-x.1', closed: mainSha, worktree_removed: false });
      expect(readFileSync(calls, 'utf8')).toBe(`bd close ex-x.1 -r ${mainSha}\nwt remove t/ex-x.1\n`);
    } finally {
      process.env.PATH = oldPath;
    }
  });
});
