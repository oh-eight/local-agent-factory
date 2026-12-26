import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkInputs, cleanEnv, globToRegExp, ownsBreach, prep, splitGlobs } from '../src/review-prep.ts';

// No inherited GIT_* (set when verify runs from a git hook): every git call here must hit the temp repo only.
for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'review-prep.ts');

let repo: string;
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
const write = (p: string, s: string) => {
  mkdirSync(dirname(join(repo, p)), { recursive: true });
  writeFileSync(join(repo, p), s);
};

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'review-prep-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'user.name', 't');
  writeFileSync(join(repo, '.git', 'info', 'exclude'), '.worktrees/\n'); // the real repo gitignores it
  write('packages/core/src/a.ts', 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  git('checkout', '-qb', 't/ex-x.1');
  write('packages/core/src/cluster/c.ts', 'export const c = 1;\n');
  write('tests/cluster.test.ts', 'test\n');
  git('add', '.');
  git('commit', '-qm', 'r1');
  git('checkout', '-q', 'main');
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('owns globs', () => {
  it('** and * cross directories, braces alternate', () => {
    expect(globToRegExp('packages/core/src/cluster/**').test('packages/core/src/cluster/deep/x.ts')).toBe(true);
    expect(globToRegExp('tests/cluster*.test.ts').test('tests/cluster.test.ts')).toBe(true);
    expect(globToRegExp('packages/db/src/{client,schema}.ts').test('packages/db/src/schema.ts')).toBe(true);
    expect(globToRegExp('packages/db/src/{client,schema}.ts').test('packages/db/src/other.ts')).toBe(false);
  });
  it('* and ? stay inside one segment; **/ matches zero or more directories', () => {
    expect(globToRegExp('packages/core/src/*.ts').test('packages/core/src/sub/x.ts')).toBe(false);
    expect(globToRegExp('packages/core/src/*.ts').test('packages/core/src/x.ts')).toBe(true);
    expect(globToRegExp('tests/cluster?.test.ts').test('tests/cluster/.test.ts')).toBe(false);
    expect(globToRegExp('tests/**/*.test.ts').test('tests/a.test.ts')).toBe(true);
    expect(globToRegExp('tests/**/*.test.ts').test('tests/a/b/c.test.ts')).toBe(true);
  });
  it('? and * inside braces keep glob meaning', () => {
    expect(globToRegExp('src/{a?b}.ts').test('src/b.ts')).toBe(false);
    expect(globToRegExp('src/{a?b}.ts').test('src/axb.ts')).toBe(true);
    expect(globToRegExp('src/{x*,y}.ts').test('src/x/z.ts')).toBe(false);
  });
  it('splits comma lists but keeps brace alternatives together', () => {
    expect(splitGlobs('packages/db/src/{client,schema}.ts, tests/**')).toEqual(['packages/db/src/{client,schema}.ts', 'tests/**']);
  });
  it('reports files outside owns', () => {
    expect(ownsBreach(['a/x.ts', 'b/y.ts'], ['a/**'])).toEqual(['b/y.ts']);
  });
});

describe('input checks', () => {
  it('refuses option-like refs and path-like bead ids', () => {
    expect(() => checkInputs('ex-x.1', '--output=/tmp/x', 'main')).toThrow(/bad ref/);
    expect(() => checkInputs('../../etc/x', 't/ex-x.1', 'main')).toThrow(/bad bead/);
    expect(() => checkInputs('ex-x.1', 't/ex-x.1', 'main..evil')).toThrow(/bad ref/);
    expect(() => checkInputs('ex-x.1', 't/ex-x.1', 'main')).not.toThrow();
  });
});

describe('prep', () => {
  let r1x = '';
  it('no --prev: full diff, no delta, no breach', () => {
    const out = prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['packages/core/src/cluster/**', 'tests/cluster*.test.ts'], risk: false });
    r1x = out.head_sha;
    expect(out.prev).toBeNull();
    expect(out.delta_diff).toBeNull();
    expect(out.owns_breach).toEqual([]);
    expect(out.files).toBe(2);
    expect(readFileSync(out.diff, 'utf8')).toContain('cluster/c.ts');
    expect(out.head_sha).toBe(git('rev-parse', 't/ex-x.1').trim());
  });

  it('--prev: a delta diff of only the commits since that head', () => {
    git('checkout', '-q', 't/ex-x.1');
    write('packages/core/src/cluster/c.ts', 'export const c = 2;\n');
    write('packages/core/src/index.ts', 'export * from "./cluster/c.js";\n');
    git('commit', '-qam', 'r2');
    git('add', '.');
    git('commit', '-qm', 'r2b');
    git('checkout', '-q', 'main');
    const out = prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['packages/core/src/cluster/**', 'tests/**', 'packages/core/src/index.ts'], risk: false, prev: r1x });
    expect(out.prev).toBe(r1x);
    expect(out.delta_diff).not.toBeNull();
    const delta = readFileSync(out.delta_diff!, 'utf8');
    expect(delta).toContain('export const c = 2');
    expect(delta).not.toContain('tests/cluster.test.ts');
    expect(out.owns_breach).toEqual([]);
  });

  it('a breach writes no delta, and --prev must be a full sha in the branch history', () => {
    const owns = ['packages/core/src/cluster/**', 'tests/**', 'packages/core/src/index.ts'];
    git('checkout', '-q', '-b', 't/ex-y.1', 'main');
    write('packages/core/src/cluster/y.ts', 'export const y = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'clean');
    const clean = git('rev-parse', 'HEAD').trim();
    write('packages/db/src/schema.ts', 'stray\n');
    git('add', '.');
    git('commit', '-qm', 'breach');
    git('checkout', '-q', 'main');
    const a = prep({ repo, bead: 'ex-y.1', branch: 't/ex-y.1', base: 'main', owns, risk: false, prev: clean });
    expect(a.owns_breach).toEqual(['packages/db/src/schema.ts']);
    expect(a.delta_diff).toBeNull();
    expect(a.owns_source).toBe('flag');
    expect(() => prep({ repo, bead: 'ex-y.1', branch: 't/ex-y.1', base: 'main', owns, risk: false, prev: 'abc' })).toThrow(/40-hex/);
    const other = git('rev-parse', 't/ex-x.1').trim();
    expect(() => prep({ repo, bead: 'ex-y.1', branch: 't/ex-y.1', base: 'main', owns, risk: false, prev: other })).toThrow(/not in t\/ex-y.1's history/);
  });

  it('a rename out of unowned territory is a breach', () => {
    git('checkout', '-q', 'main');
    write('packages/db/src/schema.ts', 'export const schema = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'schema on main');
    git('checkout', '-q', '-b', 't/ex-r.1', 'main');
    mkdirSync(join(repo, 'packages/core/src/cluster'), { recursive: true });
    git('mv', 'packages/db/src/schema.ts', 'packages/core/src/cluster/moved.ts');
    git('commit', '-qm', 'move');
    git('checkout', '-q', 'main');
    const out = prep({ repo, bead: 'ex-r.1', branch: 't/ex-r.1', base: 'main', owns: ['packages/core/src/cluster/**'], risk: false });
    expect(out.owns_breach).toEqual(['packages/db/src/schema.ts']);
  });

  it('CLI runs through a symlinked path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rp link '));
    try {
      const link = join(dir, 'loop');
      symlinkSync(join(dirname(CLI), '..'), link);
      const r = spawnSync('node', [join(link, 'src', 'review-prep.ts')], { encoding: 'utf8' });
      expect(r.status).toBe(2);
      expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the risk classifier unless told not to', () => {
    const out = prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['**'], risk: true });
    expect(out.risk).toMatchObject({ level: expect.stringMatching(/^(low|medium|high)$/) });
  });

  // A fake bd on PATH answers `bd show <id> --json` with the owns the test wants.
  const fakeBd = (owns: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'fake-bd-'));
    writeFileSync(join(dir, 'bd'), `#!/bin/sh\necho '${JSON.stringify({ metadata: { owns } })}'\n`, { mode: 0o755 });
    return { dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } };
  };

  it('CLI: bad input is exit 2 with a JSON error, not a breach', () => {
    const r = spawnSync('node', [CLI, '--bead', 'ex-x.1', '--branch', '--output=/tmp/x'], { encoding: 'utf8', cwd: repo });
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: false });
    const r2 = spawnSync('node', [CLI, '--bead', 'ex-x.1', '--branch', 't/nope'], { encoding: 'utf8', cwd: repo });
    expect(r2.status).toBe(2);
    expect(JSON.parse(r2.stdout.trim())).toMatchObject({ ok: false });
  });

  it('CLI has no --owns, --no-risk, --repo or --base, even under the test runner', () => {
    for (const flags of [['--owns', '**'], ['--no-risk'], ['--repo', repo], ['--base', 't/ex-x.1']]) {
      const r = spawnSync('node', [CLI, '--bead', 'ex-x.1', '--branch', 't/ex-x.1', ...flags], { encoding: 'utf8', cwd: repo, env: { ...process.env, VITEST: 'true' } });
      expect(r.status).toBe(2);
      expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: false, error: expect.stringContaining('Unknown option') });
    }
  });

  it('CLI ignores GIT_* and BEADS_* overrides', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'elsewhere-'));
    const bd = fakeBd(['**']);
    try {
      const env = { ...bd.env, GIT_DIR: join(elsewhere, '.git'), GIT_OBJECT_DIRECTORY: elsewhere, BEADS_DB: join(elsewhere, 'x.db') };
      const r = spawnSync('node', [CLI, '--bead', 'ex-x.1', '--branch', 't/ex-x.1'], { encoding: 'utf8', cwd: repo, env });
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout.trim()) as { base_sha: string; repo: string; owns_source: string };
      expect(out.base_sha).toBe(git('rev-parse', 'refs/heads/main').trim());
      expect(out.repo).toBe(realpathSync(repo));
      expect(out.owns_source).toBe('bead');
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
      rmSync(bd.dir, { recursive: true, force: true });
    }
  });

  it('cleanEnv drops git and beads overrides, keeps the rest', () => {
    expect(cleanEnv({ GIT_DIR: 'x', git_dir: 'x', BEADS_DB: 'y', BD_ACTOR: 'z', PATH: '/bin', HOME: '/h' })).toEqual({ PATH: '/bin', HOME: '/h' });
  });

  it('reports the base it diffed against', () => {
    const out = prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['**'], risk: false });
    expect(out.base).toBe('main');
    expect(out.base_sha).toBe(git('rev-parse', 'refs/heads/main').trim());
    expect(out.repo).toBe(realpathSync(repo));
  });

  it('CLI prints one JSON line and exits 1 on an ownership breach', () => {
    const bd = fakeBd(['packages/core/src/cluster/**']);
    try {
      const r = spawnSync('node', [CLI, '--bead', 'ex-c.1', '--branch', 't/ex-x.1'], { encoding: 'utf8', cwd: repo, env: bd.env });
      expect(r.status).toBe(1);
      const lines = r.stdout.trim().split('\n');
      expect(lines).toHaveLength(1);
      const out = JSON.parse(lines[0]!) as { owns_breach: string[]; owns_source: string };
      expect(out.owns_breach).toContain('tests/cluster.test.ts');
      expect(out.owns_source).toBe('bead');
      expect(existsSync(join(repo, '.worktrees', '.scratch', 'ex-c.1.diff'))).toBe(true);
    } finally {
      rmSync(bd.dir, { recursive: true, force: true });
    }
  });
});

describe('hostile refs and scratch entries', () => {
  it('a tag shadowing main does not move the merge-base past unreviewed commits', () => {
    git('checkout', '-qb', 't/ex-tag.1', 'main');
    write('packages/core/src/evil.ts', 'export const evil = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'payload');
    git('tag', 'main');
    write('packages/core/src/fine.ts', 'export const fine = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'benign');
    git('checkout', '-q', 'main');
    try {
      const out = prep({ repo, bead: 'ex-tag.1', branch: 't/ex-tag.1', base: 'main', owns: ['packages/core/src/fine.ts'], risk: false });
      expect(out.owns_breach).toContain('packages/core/src/evil.ts');
      expect(readFileSync(out.diff, 'utf8')).toContain('evil.ts');
    } finally {
      git('tag', '-d', 'main');
    }
  });

  it('a planted symlink at the diff path is replaced, never written through', () => {
    const target = join(repo, 'victim.txt');
    writeFileSync(target, 'untouched\n');
    mkdirSync(join(repo, '.worktrees', '.scratch'), { recursive: true });
    const link = join(repo, '.worktrees', '.scratch', 'ex-x.1.diff');
    rmSync(link, { force: true });
    symlinkSync(target, link);
    const out = prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['packages/core/src/cluster/**', 'tests/**', 'packages/core/src/index.ts'], risk: false });
    expect(readFileSync(target, 'utf8')).toBe('untouched\n');
    expect(readFileSync(out.diff, 'utf8')).toContain('cluster/c.ts');
  });

  it('refuses a scratch directory that is a symlink', () => {
    const scratch = join(repo, '.worktrees', '.scratch');
    const elsewhere = mkdtempSync(join(tmpdir(), 'scratch-elsewhere-'));
    rmSync(scratch, { recursive: true, force: true });
    symlinkSync(elsewhere, scratch);
    try {
      expect(() => prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['**'], risk: false })).toThrow(/not a real directory/);
    } finally {
      unlinkSync(scratch);
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
