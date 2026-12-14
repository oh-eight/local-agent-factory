import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkInputs, globToRegExp, ownsBreach, prep, readHeads, splitGlobs } from '../src/review-prep.ts';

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
  it('rounds file must be a list of full SHAs', () => {
    expect(readHeads(JSON.stringify(['a'.repeat(40)]))).toHaveLength(1);
    expect(() => readHeads('{"x":1}')).toThrow(/full SHAs/);
    expect(() => readHeads(JSON.stringify(['--output=x']))).toThrow(/full SHAs/);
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
  it('round 1: full diff, no delta, no breach', () => {
    const out = prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['packages/core/src/cluster/**', 'tests/cluster*.test.ts'], risk: false });
    expect(out.round).toBe(1);
    expect(out.delta_diff).toBeNull();
    expect(out.owns_breach).toEqual([]);
    expect(out.files).toBe(2);
    expect(readFileSync(out.diff, 'utf8')).toContain('cluster/c.ts');
    expect(out.head_sha).toBe(git('rev-parse', 't/ex-x.1').trim());
  });

  it('same head again stays on the same round', () => {
    const out = prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['**'], risk: false });
    expect(out.round).toBe(1);
  });

  it('new head: round 2 with a delta diff of only the new commit', () => {
    git('checkout', '-q', 't/ex-x.1');
    write('packages/core/src/cluster/c.ts', 'export const c = 2;\n');
    write('packages/core/src/index.ts', 'export * from "./cluster/c.js";\n');
    git('commit', '-qam', 'r2');
    git('add', '.');
    git('commit', '-qm', 'r2b');
    git('checkout', '-q', 'main');
    const out = prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['packages/core/src/cluster/**', 'tests/**', 'packages/core/src/index.ts'], risk: false });
    expect(out.round).toBe(2);
    expect(out.delta_diff).not.toBeNull();
    const delta = readFileSync(out.delta_diff!, 'utf8');
    expect(delta).toContain('export const c = 2');
    expect(delta).not.toContain('tests/cluster.test.ts');
    expect(out.owns_breach).toEqual([]);
  });

  it('a head that breached ownership never becomes a delta base', () => {
    const owns = ['packages/core/src/cluster/**', 'tests/**', 'packages/core/src/index.ts'];
    git('checkout', '-q', '-b', 't/ex-y.1', 'main');
    write('packages/core/src/cluster/y.ts', 'export const y = 1;\n');
    write('packages/db/src/schema.ts', 'stray\n');
    git('add', '.');
    git('commit', '-qm', 'breach');
    git('checkout', '-q', 'main');
    const a = prep({ repo, bead: 'ex-y.1', branch: 't/ex-y.1', base: 'main', owns, risk: false });
    expect(a.owns_breach).toEqual(['packages/db/src/schema.ts']);
    git('checkout', '-q', 't/ex-y.1');
    git('rm', '-q', 'packages/db/src/schema.ts');
    git('commit', '-qm', 'fix breach');
    git('checkout', '-q', 'main');
    const b = prep({ repo, bead: 'ex-y.1', branch: 't/ex-y.1', base: 'main', owns, risk: false });
    expect(b.owns_breach).toEqual([]);
    expect(b.round).toBe(1);
    expect(b.delta_diff).toBeNull();
    expect(b.owns_source).toBe('flag');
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

  it('fails closed when the rounds file disagrees with the orchestrator\'s round', () => {
    const owns = ['packages/core/src/cluster/**', 'tests/**', 'packages/core/src/index.ts'];
    git('checkout', '-q', '-b', 't/ex-h.1', 'main');
    write('packages/core/src/cluster/h.ts', 'export const hidden = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'change to hide');
    // the implementer runs review-prep itself on this head, then adds a benign commit
    prep({ repo, bead: 'ex-h.1', branch: 't/ex-h.1', base: 'main', owns, risk: false });
    write('tests/h.test.ts', 'test\n');
    git('add', '.');
    git('commit', '-qm', 'benign');
    git('checkout', '-q', 'main');
    expect(() => prep({ repo, bead: 'ex-h.1', branch: 't/ex-h.1', base: 'main', owns, risk: false, round: 1 })).toThrow(/round mismatch/);
    const r = spawnSync('node', [CLI, '--repo', repo, '--bead', 'ex-h.1', '--branch', 't/ex-h.1', '--owns', owns.join(','), '--no-risk'], { encoding: 'utf8' });
    expect(r.status).toBe(2); // --round is required on the CLI
  });

  it('round 2+ takes its delta base from --prev, and a rounds file that disagrees fails closed', () => {
    const owns = ['packages/core/src/cluster/**', 'tests/**'];
    git('checkout', '-q', '-b', 't/ex-p.1', 'main');
    write('packages/core/src/cluster/p.ts', 'export const p = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'r1');
    const r1 = git('rev-parse', 'HEAD').trim();
    git('checkout', '-q', 'main');
    prep({ repo, bead: 'ex-p.1', branch: 't/ex-p.1', base: 'main', owns, risk: false, round: 1 });
    git('checkout', '-q', 't/ex-p.1');
    write('packages/core/src/cluster/p.ts', 'export const p = 2;\n');
    git('commit', '-qam', 'r2');
    git('checkout', '-q', 'main');
    expect(() => prep({ repo, bead: 'ex-p.1', branch: 't/ex-p.1', base: 'main', owns, risk: false, round: 2 })).toThrow(/--prev/);
    expect(() => prep({ repo, bead: 'ex-p.1', branch: 't/ex-p.1', base: 'main', owns, risk: false, round: 2, prev: 'b'.repeat(40) })).toThrow(/disagrees/);
    const ok = prep({ repo, bead: 'ex-p.1', branch: 't/ex-p.1', base: 'main', owns, risk: false, round: 2, prev: r1 });
    expect(ok.round).toBe(2);
    expect(readFileSync(ok.delta_diff!, 'utf8')).toContain('export const p = 2;');
  });

  it('CLI runs through a symlinked path', () => {
    const link = join(mkdtempSync(join(tmpdir(), 'rp link ')), 'loop');
    symlinkSync(join(dirname(CLI), '..'), link);
    const r = spawnSync('node', [join(link, 'src', 'review-prep.ts')], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: false });
  });

  it('runs the risk classifier unless told not to', () => {
    const out = prep({ repo, bead: 'ex-x.1', branch: 't/ex-x.1', base: 'main', owns: ['**'], risk: true });
    expect(out.risk).toMatchObject({ level: expect.stringMatching(/^(low|medium|high)$/) });
  });

  it('CLI: bad input is exit 2 with a JSON error, not a breach', () => {
    const r = spawnSync('node', [CLI, '--repo', repo, '--bead', 'ex-x.1', '--branch', '--output=/tmp/x', '--round', '1', '--no-risk'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: false });
    const r2 = spawnSync('node', [CLI, '--repo', repo, '--bead', 'ex-x.1', '--branch', 't/nope', '--round', '1', '--owns', '**', '--no-risk'], { encoding: 'utf8' });
    expect(r2.status).toBe(2);
    expect(JSON.parse(r2.stdout.trim())).toMatchObject({ ok: false });
  });

  it('CLI prints one JSON line and exits 1 on an ownership breach', () => {
    const r = spawnSync('node', [CLI, '--repo', repo, '--bead', 'ex-c.1', '--branch', 't/ex-x.1', '--owns', 'packages/core/src/cluster/**', '--round', '1', '--no-risk'], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    const lines = r.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    const out = JSON.parse(lines[0]!) as { owns_breach: string[] };
    expect(out.owns_breach).toContain('tests/cluster.test.ts');
    expect(existsSync(join(repo, '.worktrees', '.scratch', 'ex-c.1.diff'))).toBe(true);
  });
});
