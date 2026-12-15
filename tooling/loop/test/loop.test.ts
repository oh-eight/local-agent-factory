import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { awaitPush, docsCheck, land, preflightProblem, pushMark, pushState, redact } from '../src/loop.ts';

const LOOP = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'loop.ts');
const DRIVE = join(dirname(fileURLToPath(import.meta.url)), '..', 'drive.sh');

let base: string;
let repo: string;
let remote: string;
// No inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE (set when verify runs from a git hook): these tests
// init repos and move refs, and must only ever touch the temp repos. Dropped from process.env itself, so every
// spawn (git init, drive.sh, the CLI) and every in-process loop.ts call is covered.
for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
const gitEnv = { ...process.env };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv }).trim();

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

describe('test isolation', () => {
  it('runs with no inherited GIT_* variables', () => {
    expect(Object.keys(process.env).filter((k) => k.startsWith('GIT_'))).toEqual([]);
  });
});

describe('docs-check', () => {
  // Each test builds its own branch off the current main, so tests stand alone under -t / .only.
  let n = 0;
  const fresh = () => {
    const b = `docs/t${++n}`;
    git(repo, 'branch', '-q', b, 'main');
    return b;
  };
  const commitOn = (branch: string, files: Record<string, string>, opts: { symlink?: [string, string] } = {}) => {
    git(repo, 'checkout', '-q', branch);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    if (opts.symlink) {
      mkdirSync(dirname(join(repo, opts.symlink[1])), { recursive: true });
      symlinkSync(opts.symlink[0], join(repo, opts.symlink[1]));
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'edit');
    git(repo, 'checkout', '-q', 'main');
    return git(repo, 'rev-parse', branch);
  };
  it('classifies a docs-only branch and checks the sha the OK named', () => {
    const b = fresh();
    const head = commitOn(b, { 'docs/plans/x.md': '# plan\n' });
    expect(docsCheck(repo, b)).toEqual({ ok: true, head_sha: head, files: 1 });
    expect(docsCheck(repo, b, head)).toEqual({ ok: true, head_sha: head, files: 1 });
  });
  it('refuses when the branch moved since the OK, even to another docs-only head', () => {
    const b = fresh();
    const pinned = commitOn(b, { 'docs/a.md': 'a\n' });
    commitOn(b, { 'docs/b.md': 'b\n' });
    expect(docsCheck(repo, b, pinned)).toMatchObject({ ok: false, error: expect.stringMatching(/moved since the OK/) });
  });
  it('refuses a branch that touches anything outside docs/', () => {
    const b = fresh();
    commitOn(b, { 'docs/a.md': 'a\n', 'src/sneaky.ts': 'export const x = 1;\n' });
    expect(docsCheck(repo, b)).toMatchObject({ ok: false, non_docs: ['src/sneaky.ts'], error: expect.stringMatching(/not docs-only/) });
  });
  it('is case-sensitive about the docs/ prefix', () => {
    const b = fresh();
    commitOn(b, { 'Docs/x.ts': 'x\n' });
    expect(docsCheck(repo, b)).toMatchObject({ ok: false, non_docs: ['Docs/x.ts'] });
  });
  it('does not trim a root-level name that starts with whitespace', () => {
    const b = fresh();
    commitOn(b, { ' docs/x.md': 'x\n' });
    expect(docsCheck(repo, b)).toMatchObject({ ok: false, non_docs: [' docs/x.md'] });
  });
  it('refuses symlinks and .git* names in any case or segment under docs/', () => {
    // Index plumbing: a case-insensitive filesystem can't hold .gitattributes and .GitAttributes side by side.
    const b = fresh();
    git(repo, 'checkout', '-q', b);
    const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: 'x\n', encoding: 'utf8', env: gitEnv }).trim();
    for (const [mode, path] of [
      ['100644', 'docs/.gitattributes'],
      ['100644', 'docs/.GitAttributes'],
      ['100644', 'docs/.GitHub/x.md'],
      ['100644', 'docs/ok.md'],
      ['120000', 'docs/src-link'],
    ]) git(repo, 'update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`);
    git(repo, 'commit', '-qm', 'control files');
    git(repo, 'reset', '-q', '--hard');
    git(repo, 'checkout', '-q', '-f', 'main');
    const out = docsCheck(repo, b) as { ok: boolean; non_docs: string[] };
    expect(out.ok).toBe(false);
    expect([...out.non_docs].sort()).toEqual(['docs/.GitAttributes', 'docs/.GitHub/x.md', 'docs/.gitattributes', 'docs/src-link']);
  });
  it('refuses a non-ASCII path under docs/', () => {
    const b = fresh();
    commitOn(b, { 'docs/‌.gitattributes': 'x\n', 'docs/café.md': 'x\n' });
    expect(docsCheck(repo, b)).toMatchObject({ ok: false });
    expect((docsCheck(repo, b) as { non_docs: string[] }).non_docs).toHaveLength(2);
  });
  it('refuses a gitlink under docs/', () => {
    const b = fresh();
    git(repo, 'checkout', '-q', b);
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(repo, 'rev-parse', 'main')},docs/sub`);
    git(repo, 'commit', '-qm', 'gitlink');
    git(repo, 'checkout', '-q', 'main');
    expect(docsCheck(repo, b)).toMatchObject({ ok: false, non_docs: ['docs/sub'] });
  });
  it('lists the source of a rename from src/ into docs/', () => {
    const b = fresh();
    git(repo, 'checkout', '-q', b);
    mkdirSync(join(repo, 'docs'), { recursive: true });
    git(repo, 'mv', '.claude/agents/reviewer.md', 'docs/reviewer.md');
    git(repo, 'commit', '-qm', 'move into docs');
    git(repo, 'checkout', '-q', 'main');
    expect(docsCheck(repo, b)).toMatchObject({ ok: false, non_docs: ['.claude/agents/reviewer.md'] });
  });
  it('judges what the merge changes on main, not one merge base (criss-cross)', () => {
    // A and B each merge the other's first commit: two merge bases. B's own diff from one base is docs-only,
    // but merging B into main (= A) also brings in a src/ change.
    const a = fresh();
    const b = fresh();
    const a1 = commitOn(a, { 'docs/a1.md': 'a1\n' });
    const b1 = commitOn(b, { 'src/b1.ts': 'b1\n' });
    git(repo, 'checkout', '-q', a);
    git(repo, 'merge', '-q', '--no-edit', '--no-ff', b1);
    git(repo, 'checkout', '-q', b);
    git(repo, 'merge', '-q', '--no-edit', '--no-ff', a1);
    git(repo, 'checkout', '-q', 'main');
    commitOn(b, { 'docs/b2.md': 'b2\n' });
    const main = git(repo, 'rev-parse', 'main');
    git(repo, 'update-ref', 'refs/heads/main', git(repo, 'rev-parse', a));
    try {
      const out = docsCheck(repo, b);
      expect(out.ok).toBe(true); // b's src change is already in main via a: the merge itself is docs-only
      expect(out.files).toBe(1);
    } finally {
      git(repo, 'update-ref', 'refs/heads/main', main);
      git(repo, 'checkout', '-q', '-f', 'main');
    }
  });
  it('refuses a branch whose merge changes nothing', () => {
    const b = fresh();
    expect(docsCheck(repo, b)).toMatchObject({ ok: false, files: 0 });
  });
  it('refuses bad input before touching git', () => {
    expect(docsCheck(repo, '--output=/tmp/x')).toMatchObject({ ok: false, error: expect.stringMatching(/bad branch/) });
    expect(docsCheck(repo, 'docs/../main')).toMatchObject({ ok: false, error: expect.stringMatching(/bad branch/) });
    expect(docsCheck(repo, 'docs/t1', 'abc1234')).toMatchObject({ ok: false, error: expect.stringMatching(/40-hex/) });
    expect(docsCheck(repo, 'docs/none')).toMatchObject({ ok: false, error: expect.stringMatching(/no local branch/) });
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
