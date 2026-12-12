import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

let repo: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim();

function write(rel: string, content: string) {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function commit(msg: string): string {
  git('add', '-A');
  git('commit', '-q', '-m', msg);
  return git('rev-parse', 'HEAD');
}

function cli(args: string[], cwd?: string) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: GIT_ENV, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const runRange = (a: string, b: string) => JSON.parse(cli(['--range', `${a}..${b}`, '--json', '--repo', repo]).stdout);

const pkgJson = (deps: Record<string, string>) => JSON.stringify({ name: 'p', dependencies: deps });

let base: string;
const shas: Record<string, string> = {};

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'risk-cli-'));
  git('init', '-q', '-b', 'main');
  write('package.json', pkgJson({ zod: '^3.23.0', left: '^1.0.0' }));
  write('products/cite/engine/src/a.ts', 'export const a = 1;\n');
  write('products/cite/engine/drizzle/0000_init.sql', 'CREATE TABLE "t" ("id" text);\n');
  base = commit('base');

  write('products/cite/engine/src/a.ts', 'export const a = 2;\n');
  write('products/cite/engine/drizzle/0001_add.sql', 'ALTER TABLE "t" ADD COLUMN "n" text;\n');
  shas.low = commit('low');

  write('products/cite/engine/drizzle/0002_drop.sql', 'ALTER TABLE "t" DROP COLUMN "n";\n');
  shas.migration = commit('migration');

  write('packages/platform/billing/src/x.ts', 'export {};\n');
  shas.billing = commit('billing');

  write('ops/secrets/staging.yaml', 'a: ENC[x]\n');
  shas.secrets = commit('secrets');

  write('ops/stacks/shared/main.tf', '# hi\n');
  shas.stack = commit('stack');

  write('package.json', pkgJson({ zod: '^4.0.0', left: '^1.2.0' }));
  shas.bump = commit('bump');

  mkdirSync(join(repo, 'products/cite/engine/drizzle'), { recursive: true });
  symlinkSync('0001_add.sql', join(repo, 'products/cite/engine/drizzle/0003_link.sql'));
  shas.symlink = commit('symlink');

  write('products/cite/engine/drizzle/0004_cr.sql', '-- harmless\rDROP TABLE "t";\n');
  shas.cr = commit('cr comment');
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('cli end to end', () => {
  it('reports low for an expand-only range, exit 0', () => {
    const r = cli(['--range', `${base}..${shas.low}`, '--json', '--repo', repo]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ level: 'low', reasons: [] });
  });

  it('--json is compact single-line, default is pretty; both parse', () => {
    const args = ['--range', `${base}..${shas.low}`, '--repo', repo];
    expect(cli([...args, '--json']).stdout.trim().split('\n')).toHaveLength(1);
    const pretty = cli(args);
    expect(pretty.stdout.trim().split('\n').length).toBeGreaterThan(1);
    expect(JSON.parse(pretty.stdout).level).toBe('low');
  });

  it('flags a destructive migration, exit 0', () => {
    const r = cli(['--range', `${shas.low}..${shas.migration}`, '--json', '--repo', repo]);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.level).toBe('high');
    expect(out.reasons).toEqual([
      expect.objectContaining({ rule: 'migration-sql', file: 'products/cite/engine/drizzle/0002_drop.sql' }),
    ]);
  });

  it('flags billing, secrets and stacks', () => {
    expect(runRange(shas.migration!, shas.billing!).reasons[0]).toMatchObject({
      rule: 'platform-auth-billing',
      file: 'packages/platform/billing/src/x.ts',
    });
    expect(runRange(shas.billing!, shas.secrets!).reasons[0]).toMatchObject({ rule: 'secrets' });
    expect(runRange(shas.secrets!, shas.stack!).reasons[0]).toMatchObject({
      rule: 'infra-stack',
      detail: 'tofu plan not wired',
    });
  });

  it('flags a major bump read from package.json across the range', () => {
    const out = JSON.parse(cli(['--range', `${shas.stack}..${shas.bump}`, '--json', '--repo', repo]).stdout);
    expect(out.level).toBe('high');
    expect(out.reasons).toHaveLength(1);
    expect(out.reasons[0]).toMatchObject({ rule: 'major-bump', file: 'package.json' });
    expect(out.reasons[0].detail).toContain('zod');
  });

  it('flags a symlink under drizzle/ (read from git modes)', () => {
    const out = JSON.parse(cli(['--range', `${shas.bump}..${shas.symlink}`, '--json', '--repo', repo]).stdout);
    expect(out.level).toBe('high');
    expect(out.reasons).toEqual([
      expect.objectContaining({ rule: 'migration-sql', file: 'products/cite/engine/drizzle/0003_link.sql' }),
    ]);
    expect(out.reasons[0].detail).toMatch(/symlink|type change/i);
  });

  it('flags DROP hidden behind a CR-terminated comment', () => {
    const out = JSON.parse(cli(['--range', `${shas.symlink}..${shas.cr}`, '--json', '--repo', repo]).stdout);
    expect(out.level).toBe('high');
    expect(out.reasons[0].detail).toMatch(/DROP/);
  });

  it('classifies a whole range cumulatively, with every reason', () => {
    const out = JSON.parse(cli(['--range', `${base}..${shas.bump}`, '--json', '--repo', repo]).stdout);
    expect(out.level).toBe('high');
    expect(out.reasons.map((r: { rule: string }) => r.rule).toSorted()).toEqual([
      'infra-stack',
      'major-bump',
      'migration-sql',
      'platform-auth-billing',
      'secrets',
    ]);
  });

  it('defaults --repo to the current directory', () => {
    const r = cli(['--range', `${base}..${shas.low}`, '--json'], repo);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).level).toBe('low');
  });

  it('accepts branch names as range ends', () => {
    git('branch', '-f', 'feature', shas.migration!);
    const r = cli(['--range', `${base}..feature`, '--json', '--repo', repo]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).level).toBe('high');
  });

  it('empty range is low', () => {
    const r = cli(['--range', `${base}..${base}`, '--json', '--repo', repo]);
    expect(JSON.parse(r.stdout)).toEqual({ level: 'low', reasons: [] });
  });

  it('usage errors: exit 2, stderr message, empty stdout', () => {
    for (const args of [[], ['--bogus'], ['--range']]) {
      const r = cli(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/risk:/);
    }
  });

  it('runtime errors: exit 1, stderr message, and a high classifier-error result on stdout', () => {
    for (const args of [
      ['--range', 'nodots', '--repo', repo],
      ['--range', `${base}...${shas.low}`, '--repo', repo],
      ['--range', 'nope..alsonope', '--repo', repo],
      ['--range', `^${base}..${shas.low}`, '--repo', repo],
      ['--range', `${base}..:${shas.low}`, '--repo', repo],
      ['--range', `${base}..${shas.low}`, '--repo', join(tmpdir(), 'definitely-not-a-repo-xyz')],
    ]) {
      const r = cli(args);
      expect(r.status, JSON.stringify(args)).toBe(1);
      expect(r.stderr).toMatch(/risk:/);
      const out = JSON.parse(r.stdout);
      expect(out.level).toBe('high');
      expect(out.reasons).toEqual([{ rule: 'classifier-error', file: '*', detail: expect.any(String) }]);
      expect(out.reasons[0].detail.length).toBeGreaterThan(0);
    }
  });

  it('does not let diff.ignoreSubmodules hide a gitlink under drizzle/', () => {
    git('config', 'diff.ignoreSubmodules', 'all');
    const before = git('rev-parse', 'HEAD');
    git('update-index', '--add', '--cacheinfo', `160000,${before},products/cite/engine/drizzle/0009_sub`);
    git('commit', '-q', '-m', 'gitlink');
    const out = JSON.parse(cli(['--range', `${before}..HEAD`, '--json', '--repo', repo]).stdout);
    expect(out.level).toBe('high');
    expect(out.reasons[0]).toMatchObject({ rule: 'migration-sql', file: 'products/cite/engine/drizzle/0009_sub' });
    git('config', '--unset', 'diff.ignoreSubmodules');
  });
});
