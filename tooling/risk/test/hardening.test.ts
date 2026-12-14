import { describe, expect, it, vi } from 'vitest';
import { classify } from '../src/classify.ts';
import { parseRange } from '../src/git.ts';
import {
  guardrailsRule,
  infraModulesRule,
  majorBumpRule,
  migrationRule,
  parseMajor,
} from '../src/rules.ts';
import type { Escalator } from '../src/types.ts';
import { makeContext } from './helpers.ts';

const MIG = 'products/cite/engine/drizzle/0003_x.sql';
const details = async (sql: string) =>
  (await migrationRule(makeContext([{ path: MIG, after: sql }]))).map((r) => r.detail);

describe('migration paths', () => {
  it.each([
    ['drizzle/.sql', 'a/drizzle/.sql'],
    ['newline in the name', 'a/drizzle/x\n.sql'],
    ['U+2028 in the name', 'a/drizzle/x .sql'],
    ['U+2029 in the name', 'a/drizzle/x y.sql'],
    ['upper-case extension', 'a/drizzle/0001.SQL'],
  ])('scans SQL at %s', async (_n, path) => {
    const reasons = await migrationRule(makeContext([{ path, after: 'DROP TABLE t;' }]));
    expect(reasons.map((r) => r.detail).join()).toMatch(/DROP/);
  });

  it.each(['a/drizzle/notes.txt', 'a/drizzle/0001.sql.bak', 'a/drizzle/meta/x.txt', 'a/drizzle/run.sh', 'a/drizzle/meta/sub/x.json', 'a/drizzle/0001.sql\n'])(
    'high on an unexpected file %j under drizzle/',
    async (path) => {
      const reasons = await migrationRule(makeContext([{ path, after: 'x' }]));
      expect(reasons).toHaveLength(1);
      expect(reasons[0]?.detail).toMatch(/unexpected file/);
    },
  );

  it('allows drizzle/meta/*.json and ignores deleted non-SQL files', async () => {
    const ctx = makeContext([
      { path: 'a/drizzle/meta/_journal.json', after: '{}' },
      { path: 'a/drizzle/meta/0001_snapshot.json', before: '{}', after: '{}' },
      { path: 'a/drizzle/notes.txt', before: 'x' },
    ]);
    expect(await migrationRule(ctx)).toEqual([]);
  });
});

describe('executable bodies', () => {
  it.each([
    ['DO with a string literal body', "DO 'BEGIN DROP TABLE x; END';"],
    ['DO with an E-string body', "DO E'BEGIN DROP TABLE x; END';"],
    ['DO with an escaped E-string body', "DO E'BEGIN \\x44ROP TABLE x; END';"],
    ['DO with octal and unicode escapes', "DO E'BEGIN \\104ROP TABLE x; \\u0044ROP TABLE y; END';"],
    ['DO with a doubled quote', "DO 'BEGIN EXECUTE ''DROP TABLE x''; END';"],
    ['CREATE OR REPLACE FUNCTION', 'CREATE OR REPLACE FUNCTION f() RETURNS void AS $$ BEGIN DROP TABLE x; END $$ LANGUAGE plpgsql;'],
    ['CREATE PROCEDURE', 'CREATE PROCEDURE p() LANGUAGE sql AS $$ DROP TABLE x $$;'],
    ['CREATE FUNCTION with a string body', "CREATE FUNCTION f() RETURNS void AS 'DROP TABLE x' LANGUAGE sql;"],
    ['a nested dollar quote inside a DO', 'DO $a$ BEGIN EXECUTE $b$DROP TABLE x$b$; END $a$;'],
  ])('re-scans %s', async (_n, sql) => {
    expect((await details(sql)).join()).toMatch(/DROP|dynamic SQL/);
  });

  it('flags EXECUTE as dynamic SQL, in DO, function bodies and at top level', async () => {
    for (const sql of [
      "DO $$ BEGIN EXECUTE 'SELECT 1'; END $$;",
      'DO $$ BEGIN EXECUTE format($f$SELECT %s$f$, 1); END $$;',
      "CREATE FUNCTION f() RETURNS void AS $$ BEGIN EXECUTE 'x'; END $$ LANGUAGE plpgsql;",
      'EXECUTE plan(1);',
      'execute plan;',
    ]) {
      expect((await details(sql)).join(), sql).toMatch(/dynamic SQL/);
    }
  });

  it('does not treat other uses of the word as dynamic SQL', async () => {
    expect(await details("SELECT 'execute';")).toEqual([]);
    expect(await details('GRANT EXECUTE ON FUNCTION f() TO app;')).toEqual([]);
    expect(await details('REVOKE EXECUTE ON FUNCTION f() FROM PUBLIC;')).toEqual([]);
    expect(await details('ALTER DEFAULT PRIVILEGES IN SCHEMA s GRANT EXECUTE ON FUNCTIONS TO app;')).toEqual([]);
    expect(await details('CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f();')).toEqual([]);
    expect(await details('CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE PROCEDURE f();')).toEqual([]);
    expect(await details('-- execute later\nSELECT 1;')).toEqual([]);
  });

  it('still masks strings in non-executable statements', async () => {
    expect(await details("COMMENT ON TABLE t IS 'drop it';")).toEqual([]);
    expect(await details("INSERT INTO t (a) VALUES ('drop table x');")).toEqual([]);
    expect(await details('SELECT $$drop table x$$;')).toEqual([]);
  });

  it('does not make a non-SQL string in a function definition unparseable', async () => {
    expect(await details("CREATE FUNCTION f() RETURNS text AS 'it''s' LANGUAGE sql;")).toEqual([]);
  });
});

describe('contract marker', () => {
  it.each(['SELECT 1; -- contract', 'SELECT 1; --contract', 'SELECT 1 -- contract: drops old col\n;', 'SELECT 1;\r\nSELECT 2; -- CONTRACT'])(
    'is found on a line comment anywhere on the line: %j',
    async (sql) => {
      expect((await details(sql)).join()).toMatch(/contract/);
    },
  );

  it('ignores comments that merely mention it', async () => {
    expect(await details('SELECT 1; -- not a contract step')).toEqual([]);
    expect(await details('SELECT 1; -- contractor')).toEqual([]);
  });
});

describe('identifier normalisation', () => {
  it('lowercases unquoted parts only', async () => {
    expect(await details('CREATE TABLE Notes (id int);\nCREATE INDEX i ON notes (id);')).toEqual([]);
    expect(await details('CREATE TABLE notes (id int);\nCREATE INDEX i ON NOTES (id);')).toEqual([]);
    expect(await details('CREATE TABLE "notes" (id int);\nCREATE INDEX i ON Notes (id);')).toEqual([]);
    expect(await details('CREATE TABLE "Notes" (id int);\nCREATE INDEX i ON "Notes" (id);')).toEqual([]);
  });

  it('does not equate a quoted mixed-case name with the folded one', async () => {
    expect((await details('CREATE TABLE "Notes" (id int);\nCREATE INDEX i ON notes (id);')).join()).toMatch(/CONCURRENTLY/);
    expect((await details('CREATE TABLE notes (id int);\nCREATE INDEX i ON "Notes" (id);')).join()).toMatch(/CONCURRENTLY/);
  });

  it('handles mixed quoted and unquoted schema parts', async () => {
    expect(await details('CREATE TABLE "public".notes (id int);\nCREATE INDEX i ON public."notes" (id);')).toEqual([]);
    expect(await details('CREATE TABLE "Public".notes (id int);\nCREATE INDEX i ON public.notes (id);')).not.toEqual([]);
  });
});

describe('more destructive SQL', () => {
  it('flags TRUNCATE', async () => {
    expect((await details('TRUNCATE TABLE t;')).join()).toMatch(/TRUNCATE/);
    expect((await details('truncate t, u restart identity;')).join()).toMatch(/TRUNCATE/);
  });

  it.each([
    'ALTER TABLE t ALTER COLUMN c TYPE bigint;',
    'ALTER TABLE t ALTER c TYPE bigint;',
    'ALTER TABLE t ALTER COLUMN c SET DATA TYPE text USING c::text;',
    'ALTER TABLE t ADD COLUMN d int, ALTER COLUMN c TYPE bigint;',
    'alter table "t" alter column "c" type bigint;',
  ])('flags a column type change: %s', async (sql) => {
    expect((await details(sql)).join()).toMatch(/column type/i);
  });

  it('does not flag harmless ALTERs', async () => {
    expect(await details('ALTER TABLE t ALTER COLUMN c SET DEFAULT 1;')).toEqual([]);
    expect(await details('ALTER TABLE t ALTER COLUMN type SET DEFAULT 1;')).toEqual([]);
    expect(await details("ALTER TYPE mood ADD VALUE 'ok';")).toEqual([]);
    expect(await details('ALTER TABLE t ADD COLUMN type text;')).toEqual([]);
  });

  it.each([
    'ALTER TABLE t ADD COLUMN c int NOT NULL;',
    'ALTER TABLE t ADD c int NOT NULL;',
    'ALTER TABLE "t" ADD COLUMN "c" text NOT NULL;',
    'ALTER TABLE t ADD COLUMN IF NOT EXISTS c numeric(10,2) NOT NULL;',
    'ALTER TABLE t ADD COLUMN a int, ADD COLUMN b int NOT NULL;',
  ])('flags ADD COLUMN ... NOT NULL without DEFAULT: %s', async (sql) => {
    expect((await details(sql)).join()).toMatch(/NOT NULL without DEFAULT/);
  });

  it.each([
    'ALTER TABLE t ADD COLUMN c int NOT NULL DEFAULT 0;',
    'ALTER TABLE t ADD COLUMN c int DEFAULT 0 NOT NULL;',
    'ALTER TABLE t ADD COLUMN c serial NOT NULL;',
    'ALTER TABLE t ADD COLUMN c int GENERATED ALWAYS AS IDENTITY NOT NULL;',
    'ALTER TABLE t ADD COLUMN c int;',
    'ALTER TABLE t ADD COLUMN c numeric(10,2), ADD COLUMN d int NOT NULL DEFAULT 1;',
    'ALTER TABLE t ADD CONSTRAINT ck CHECK (a IS NOT NULL);',
    'ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES u (id);',
  ])('does not flag: %s', async (sql) => {
    expect(await details(sql)).toEqual([]);
  });
});

describe('infraModulesRule', () => {
  it('flags ops/modules and ops/envs changes unconditionally', async () => {
    const ctx = makeContext(
      [
        { path: 'ops/modules/vpc/main.tf', before: 'a', after: 'b' },
        { path: 'ops/envs/prod/main.tf', after: 'b' },
        { path: 'ops/stacks/x/main.tf', after: 'b' },
        { path: 'ops/modulesx/a.tf', after: 'b' },
      ],
      async () => ({ destructive: false, detail: 'safe' }),
    );
    const reasons = await infraModulesRule(ctx);
    expect(reasons.map((r) => r.file)).toEqual(['ops/modules/vpc/main.tf', 'ops/envs/prod/main.tf']);
    expect(reasons[0]).toMatchObject({ rule: 'infra-modules-envs' });
  });
});

const runGuardrails = (changes: Parameters<typeof makeContext>[0]) => guardrailsRule(makeContext(changes));

const rootPkg = (o: object) => JSON.stringify({ name: 'root', ...o });

describe('guardrailsRule: more controls', () => {

  it.each([
    '.claude/agents/reviewer.md',
    '.claude/skills/build/SKILL.md',
    '.claude/hooks/pre.sh',
    '.claude/settings.local.json',
    'products/cite/web/.claude/settings.json',
    '.github/workflows/ci.yml',
    '.sops.yaml',
    'ops/secrets/.sops.yaml',
    'pnpm-workspace.yaml',
    '.gitattributes',
    'packages/core/.gitattributes',
    'tooling/loop/src/review-prep.ts',
    'tooling/loop/drive.sh',
  ])('flags %s', async (path) => {
    expect(await runGuardrails([{ path, before: 'a', after: 'b' }])).toHaveLength(1);
  });

  it('flags root package.json scripts changes, not other edits', async () => {
    expect(await runGuardrails([{ path: 'package.json', before: rootPkg({ scripts: { a: '1' } }), after: rootPkg({ scripts: { a: '2' } }) }])).toHaveLength(1);
    expect(await runGuardrails([{ path: 'package.json', before: rootPkg({}), after: rootPkg({ scripts: { a: '2' } }) }])).toHaveLength(1);
    expect(await runGuardrails([{ path: 'package.json', before: rootPkg({ scripts: { a: '1' } }), after: rootPkg({}) }])).toHaveLength(1);
    expect(
      await runGuardrails([{ path: 'package.json', before: rootPkg({ scripts: { a: '1', b: '2' }, dependencies: { x: '1' } }), after: rootPkg({ dependencies: { x: '1.1' }, scripts: { b: '2', a: '1' } }) }]),
    ).toEqual([]);
    expect(await runGuardrails([{ path: 'products/cite/engine/package.json', before: rootPkg({ scripts: { a: '1' } }), after: rootPkg({ scripts: { a: '2' } }) }])).toEqual([]);
  });

  it('fails closed on an unreadable or unparseable root package.json', async () => {
    for (const change of [
      { path: 'package.json', before: '{ nope', after: '{}' },
      { path: 'package.json', status: 'M' as const, before: '{}' },
      { path: 'package.json', before: '{}', after: '{}', readThrows: true },
    ]) {
      const reasons = await runGuardrails([change]);
      expect(reasons).toHaveLength(1);
      expect(reasons[0]?.detail).toMatch(/could not read|unparseable/);
    }
  });
});

describe('parseMajor: highest allowed major', () => {
  it.each([
    ['>=1 <3', 2],
    ['>=1.0.0 <3.0.0', 2],
    ['>= 1.0.0 < 3.0.0', 2],
    ['<3.0.0', 2],
    ['<3', 2],
    ['<3.1.0', 3],
    ['<=3.1.0', 3],
    ['<=3.0.0', 3],
    ['1.2.3 - 2.0.0', 2],
    ['1 - 3.x', 3],
    ['^1 || <5', 4],
    ['^0.1.0', 0],
    ['>=2', 2],
  ])('%s -> %i', (range, major) => {
    expect(parseMajor(range)).toBe(major);
  });
});

const pkgDoc = (o: Record<string, unknown>) => JSON.stringify({ name: 'p', ...o });

const bumpDiff = (before: Record<string, unknown>, after: Record<string, unknown>, path = 'p/package.json') =>
  majorBumpRule(makeContext([{ path, before: pkgDoc(before), after: pkgDoc(after) }]));

const wsYaml = (extra: string) => `packages:\n  - apps/*\n${extra}`;

const wsRun = (before: string, after: string) => majorBumpRule(makeContext([{ path: 'pnpm-workspace.yaml', before, after }]));

describe('majorBumpRule: round three', () => {

  describe('per-section comparison', () => {
    it('a peer range does not raise the baseline for installed sections', async () => {
      const reasons = await bumpDiff(
        { dependencies: { a: '^1.0.0' }, peerDependencies: { a: '^3.0.0' } },
        { dependencies: { a: '^2.0.0' }, peerDependencies: { a: '^3.0.0' } },
      );
      expect(reasons).toHaveLength(1);
      expect(reasons[0]?.detail).toContain('a: ^1.0.0 -> ^2.0.0');
    });

    it('flags a peer-only rise', async () => {
      expect(await bumpDiff({ peerDependencies: { a: '^1.0.0' } }, { peerDependencies: { a: '^2.0.0' } })).toHaveLength(1);
    });

    it('a move into peerDependencies is compared against the installed baseline', async () => {
      expect(await bumpDiff({ dependencies: { a: '^1.0.0' } }, { peerDependencies: { a: '^1.0.0' } })).toEqual([]);
      expect(await bumpDiff({ dependencies: { a: '^1.0.0' } }, { peerDependencies: { a: '^2.0.0' } })).toHaveLength(1);
    });

    it('an entry newly in a section is compared against the installed baseline, not peer', async () => {
      expect(
        await bumpDiff({ peerDependencies: { a: '^3.0.0' }, dependencies: {} }, { dependencies: { a: '^1.0.0' }, peerDependencies: { a: '^3.0.0' } }),
      ).toEqual([]);
    });

    it('uses the highest allowed major, including ceilings', async () => {
      expect(await bumpDiff({ dependencies: { a: '>=1 <3' } }, { dependencies: { a: '>=1 <4' } })).toHaveLength(1);
      expect(await bumpDiff({ dependencies: { a: '>=1 <3.0.0' } }, { dependencies: { a: '>=1 <3.0.0' } })).toEqual([]);
      expect(await bumpDiff({ dependencies: { a: '^1' } }, { dependencies: { a: '1 - 3.0.0' } })).toHaveLength(1);
      expect(await bumpDiff({ dependencies: { a: '^1' } }, { dependencies: { a: '^1 || ^2' } })).toHaveLength(1);
    });

    it('^0.x to ^0.y stays low (majors only)', async () => {
      expect(await bumpDiff({ dependencies: { a: '^0.1.0' } }, { dependencies: { a: '^0.9.0' } })).toEqual([]);
    });
  });

  describe('previous range without a parseable major', () => {
    it.each([
      ['*', 'latest'],
      ['*', '^2.0.0'],
      ['latest', '1.0.0'],
      ['github:a/b#v1', 'github:a/b#v2'],
      ['catalog:', 'catalog:other'],
      ['file:../a', 'file:../b'],
    ])('any text change is high: %s -> %s', async (a, b) => {
      expect(await bumpDiff({ dependencies: { x: a } }, { dependencies: { x: b } })).toHaveLength(1);
    });

    it('an unchanged range is not flagged', async () => {
      expect(await bumpDiff({ dependencies: { x: '*' } }, { dependencies: { x: '*' }, devDependencies: { y: '^1' } })).toEqual([]);
      expect(await bumpDiff({ dependencies: { x: 'catalog:' } }, { dependencies: { x: 'catalog:' } })).toEqual([]);
    });
  });

  describe('catalog: ranges', () => {
    it('a pinned version turning into catalog: is high', async () => {
      expect(await bumpDiff({ dependencies: { x: '^1.0.0' } }, { dependencies: { x: 'catalog:' } })).toHaveLength(1);
    });
  });

  describe('overrides, resolutions and packageManager', () => {
    it.each([
      ['overrides', { overrides: { a: '^1.0.0' } }, { overrides: { a: '^2.0.0' } }],
      ['resolutions', { resolutions: { a: '1.0.0' } }, { resolutions: { a: '2.0.0' } }],
      ['pnpm.overrides', { pnpm: { overrides: { a: '^1.0.0' } } }, { pnpm: { overrides: { a: '^2.0.0' } } }],
      ['nested npm overrides', { overrides: { a: { '.': '^1.0.0', b: '^1.0.0' } } }, { overrides: { a: { '.': '^1.0.0', b: '^2.0.0' } } }],
      ['selector keys', { pnpm: { overrides: { 'a@^1>b': '1.0.0' } } }, { pnpm: { overrides: { 'a@^1>b': '2.0.0' } } }],
    ])('flags a major rise in %s', async (_n, before, after) => {
      const reasons = await bumpDiff(before, after);
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toMatchObject({ rule: 'major-bump', file: 'p/package.json' });
    });

    it('does not flag minor override changes, and an override does not interact with dependencies', async () => {
      expect(await bumpDiff({ overrides: { a: '^1.0.0' } }, { overrides: { a: '^1.5.0' } })).toEqual([]);
      expect(await bumpDiff({ dependencies: { a: '^1.0.0' } }, { dependencies: { a: '^1.0.0' }, overrides: { a: '^2.0.0' } })).toEqual([]);
    });

    it('flags a packageManager major rise or manager change, not minors', async () => {
      expect(await bumpDiff({ packageManager: 'pnpm@10.1.0' }, { packageManager: 'pnpm@11.0.0' })).toHaveLength(1);
      expect(await bumpDiff({ packageManager: 'pnpm@10.1.0+sha512.abc' }, { packageManager: 'pnpm@10.9.0' })).toEqual([]);
      expect(await bumpDiff({ packageManager: 'pnpm@10.1.0' }, { packageManager: 'yarn@10.1.0' })).toHaveLength(1);
      expect(await bumpDiff({ packageManager: 'pnpm@10.1.0' }, { packageManager: 'garbage' })).toHaveLength(1);
    });
  });

  describe('moves and renames of package.json', () => {
    it('compares an added package.json with a deleted one of the same name', async () => {
      const ctx = makeContext([
        { path: 'old/package.json', before: pkgDoc({ name: 'pkg', dependencies: { zod: '^3.0.0' } }) },
        { path: 'new/package.json', after: pkgDoc({ name: 'pkg', dependencies: { zod: '^4.0.0' } }) },
      ]);
      const reasons = await majorBumpRule(ctx);
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toMatchObject({ file: 'new/package.json' });
      expect(reasons[0]?.detail).toContain('zod');
    });

    it('a matching move without a bump is clean', async () => {
      const body = pkgDoc({ name: 'pkg', dependencies: { zod: '^3.0.0' } });
      expect(await majorBumpRule(makeContext([{ path: 'old/package.json', before: body }, { path: 'new/package.json', after: body }]))).toEqual([]);
    });

    it('a brand-new package with no deleted namesake is not flagged', async () => {
      const ctx = makeContext([
        { path: 'new/package.json', after: pkgDoc({ name: 'fresh', dependencies: { zod: '^9.0.0' } }) },
        { path: 'old/package.json', before: pkgDoc({ name: 'other', dependencies: { zod: '^1.0.0' } }) },
      ]);
      expect(await majorBumpRule(ctx)).toEqual([]);
    });

    it('fails closed on an unparseable added package.json', async () => {
      const reasons = await majorBumpRule(makeContext([{ path: 'new/package.json', after: '{ nope' }]));
      expect(reasons).toHaveLength(1);
      expect(reasons[0]?.detail).toMatch(/unparseable/);
    });
  });

  describe('pnpm-workspace.yaml', () => {

    it('flags a catalog, catalogs or overrides change', async () => {
      for (const key of ['catalog', 'catalogs', 'overrides']) {
        const reasons = await wsRun(wsYaml(`${key}:\n  zod: ^3.0.0\n`), wsYaml(`${key}:\n  zod: ^4.0.0\n`));
        expect(reasons, key).toHaveLength(1);
        expect(reasons[0]).toMatchObject({ rule: 'major-bump', file: 'pnpm-workspace.yaml' });
      }
      expect(await wsRun(wsYaml(''), wsYaml('catalog:\n  zod: ^3.0.0\n'))).toHaveLength(1);
      expect(await wsRun(wsYaml('catalog:\n  zod: ^3.0.0\n'), wsYaml(''))).toHaveLength(1);
    });

    it('ignores comments, other keys and unrelated edits', async () => {
      const cat = 'catalog:\n  zod: ^3.0.0 # pinned\n';
      expect(await wsRun(wsYaml(cat), `packages:\n  - apps/*\n  - tooling/*\n# hi\n${cat.replace(' # pinned', '')}`)).toEqual([]);
      expect(await wsRun(wsYaml(`${cat}minimumReleaseAge: 1440\n`), wsYaml(`${cat}minimumReleaseAge: 60\n`))).toEqual([]);
    });

    it('fails closed when it cannot be read', async () => {
      const reasons = await majorBumpRule(makeContext([{ path: 'pnpm-workspace.yaml', status: 'M', before: 'a: 1' }]));
      expect(reasons).toHaveLength(1);
      expect(reasons[0]?.detail).toMatch(/could not read/);
    });
  });
});

describe('parseRange', () => {
  it('accepts a..b', () => {
    expect(parseRange('main..feature/x')).toEqual({ from: 'main', to: 'feature/x' });
  });

  it.each(['nodots', 'a...b', '^a..b', '!a..b', ':a..b', 'a..^b', 'a..!b', 'a..:b', '-a..b', 'a..-b', 'a..b..c', '..b', 'a..', ' a..b', 'a b..c'])(
    'rejects %j',
    (r) => {
      expect(() => parseRange(r)).toThrow(/invalid range/);
    },
  );
});

const lowContext = () => makeContext([{ path: 'products/cite/engine/src/a.ts', before: 'a', after: 'b' }]);

describe('escalator hardening', () => {

  it('hands the escalator a frozen copy, so it cannot rewrite the deterministic result', async () => {
    let seen: Parameters<Escalator>[0] | undefined;
    const escalator: Escalator = async (input) => {
      seen = input;
      (input.deterministic.reasons as unknown[]).push({ rule: 'x', file: 'y', detail: 'z' });
      return { escalate: false, reasons: [] };
    };
    const result = await classify(lowContext(), { escalator, getDiff: () => 'd' });
    expect(Object.isFrozen(seen)).toBe(true);
    expect(Object.isFrozen(seen?.deterministic)).toBe(true);
    expect(Object.isFrozen(seen?.files)).toBe(true);
    // The mutation attempt threw: fail closed, not a silent change.
    expect(result.level).toBe('high');
    expect(result.reasons[0]).toMatchObject({ rule: 'escalator-error' });
  });

  it('the copy is not the object classify returns', async () => {
    let seen: Parameters<Escalator>[0] | undefined;
    const result = await classify(lowContext(), {
      escalator: async (i) => {
        seen = i;
        return { escalate: false, reasons: [] };
      },
      getDiff: () => 'd',
    });
    expect(seen?.deterministic).toEqual(result);
    expect(seen?.deterministic).not.toBe(result);
  });

  it('times out to high when the escalator hangs', async () => {
    const result = await classify(lowContext(), { escalator: () => new Promise(() => {}), getDiff: () => 'd', escalatorTimeoutMs: 20 });
    expect(result.level).toBe('high');
    expect(result.reasons[0]).toMatchObject({ rule: 'escalator-error' });
    expect(result.reasons[0]?.detail).toMatch(/timed out/);
  });

  it('defaults the timeout to 30 s and does not leave timers behind on success', async () => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const p = classify(lowContext(), { escalator: () => new Promise(() => {}), getDiff: () => 'd' }).then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      expect((await p).level).toBe('high');

      const ok = classify(lowContext(), { escalator: async () => ({ escalate: false, reasons: [] }), getDiff: () => 'd' });
      await vi.advanceTimersByTimeAsync(0);
      await ok;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('string-escaping settings (parser differential)', () => {
  // With standard_conforming_strings off, Postgres reads 'a\'' as the string a'
  // and runs the DROP; the standard scan would mask it inside one long string.
  const sneaky = "SELECT 'a\\'' ; DROP TABLE users; -- '";

  it('fails closed when plain strings tokenise differently with backslash escapes', async () => {
    expect(await details(sneaky)).toContain('unparseable SQL');
    expect(await details(`DO $$ BEGIN PERFORM 'a\\'' ; DROP TABLE users; -- '\n END $$;`)).toContain('unparseable SQL');
  });

  it.each([
    'SET standard_conforming_strings = off;',
    'SET LOCAL standard_conforming_strings TO off;',
    "SELECT set_config('standard_conforming_strings', 'off', false);",
    'ALTER DATABASE app SET standard_conforming_strings = off;',
    'ALTER ROLE app SET "standard_conforming_strings" = off;',
    "SET backslash_quote = 'on';",
  ])('flags %s', async (sql) => {
    expect((await details(sql)).join()).toMatch(/string escaping/);
  });

  it('leaves backslashes that read the same either way alone', async () => {
    expect(await details("SELECT 'C:\\\\temp', 'a\\nb', E'x\\'y';")).toEqual([]);
  });
});

describe('guardrailsRule: code-executing config', () => {
  it.each(['.worktree.yml', '.worktree.yaml', '.pnpmfile.cjs', '.pnpmfile.js', 'products/x/.pnpmfile.mjs', '.npmrc', 'products/x/.npmrc'])(
    'flags %s',
    async (path) => {
      expect(await runGuardrails([{ path, before: 'a', after: 'b' }])).toHaveLength(1);
    },
  );

  it('does not flag lookalikes', async () => {
    expect(await runGuardrails([{ path: 'docs/npmrc.md', after: 'x' }, { path: 'x.pnpmfile.cjs.bak', after: 'x' }])).toEqual([]);
  });

  it('flags root package.json pnpm block changes', async () => {
    for (const [before, after] of [
      [{}, { pnpm: { onlyBuiltDependencies: ['esbuild'] } }],
      [{ pnpm: { patchedDependencies: { a: 'patches/a.patch' } } }, { pnpm: { patchedDependencies: { a: 'patches/b.patch' } } }],
      [{ pnpm: { neverBuiltDependencies: [] } }, {}],
    ]) {
      expect(await runGuardrails([{ path: 'package.json', before: rootPkg(before as object), after: rootPkg(after as object) }])).toHaveLength(1);
    }
  });
});

describe('string-escaping settings: round two', () => {
  it('scans a plain-string executable body under both decodings', async () => {
    // Standard: one `--` comment hides the DROP. With standard_conforming_strings off, \n ends it.
    expect((await details("DO 'BEGIN PERFORM 1; -- x\\nDROP TABLE t; END';")).join()).toMatch(/DROP/);
    expect((await details("CREATE FUNCTION f() RETURNS void AS 'SELECT 1; -- x\\nDROP TABLE t' LANGUAGE sql;")).join()).toMatch(/DROP/);
  });

  it('an E-string body: \\n ends a comment', async () => {
    expect((await details("DO E'BEGIN PERFORM 1; -- x\\nDROP TABLE t; END';")).join()).toMatch(/DROP/);
  });

  it.each([
    "SELECT set_config('standard_' || 'conforming_strings', 'off', false);",
    "SELECT pg_catalog.set_config(E'standard\\x5fconforming_strings', 'off', false);",
    'SET U&"standard\\005fconforming_strings" = off;',
    "SELECT U&'d\\0061t\\+000061';",
  ])('flags hidden setting names: %s', async (sql) => {
    expect((await details(sql)).join()).toMatch(/set_config|U&/);
  });
});

describe('string-escaping settings: round three', () => {
  it('finds setting names spelled with escapes inside a decoded executable body', async () => {
    expect((await details("DO E'BEGIN PERFORM set\\x5fconfig(''a'', ''b'', false); END';")).join()).toMatch(/set_config/);
    expect((await details("DO E'BEGIN SET standard\\x5fconforming_strings = off; END';")).join()).toMatch(/string escaping/);
    expect((await details("DO E'BEGIN SET U\\x26\"x\" = 1; END';")).join()).toMatch(/U&/);
  });

  it('fails closed when the escape-mode reading of a function string body is unparseable', async () => {
    // Outer string is clean either way. Standard reading: `SELECT \x27abc`, fine.
    // Escape reading: `SELECT 'abc`, a string that never closes.
    const sql = "CREATE FUNCTION f() RETURNS void AS 'SELECT \\x27abc' LANGUAGE sql;";
    expect(await details(sql)).toContain('unparseable SQL');
    expect(await details("CREATE FUNCTION f() RETURNS void AS 'SELECT 1' LANGUAGE sql;")).toEqual([]);
  });
});
