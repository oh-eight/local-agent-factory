import { describe, expect, it } from 'vitest';
import {
  authBillingRule,
  guardrailsRule,
  infraStackRule,
  majorBumpRule,
  migrationRule,
  parseMajor,
  secretsRule,
} from '../src/rules.ts';
import { makeContext, pkg } from './helpers.ts';

const mig = (sql: string, path = 'products/cite/engine/drizzle/0003_x.sql') =>
  makeContext([{ path, after: sql }]);

const details = async (sql: string) => (await migrationRule(mig(sql))).map((r) => r.detail);

describe('migrationRule', () => {
  it('passes an expand-only migration', async () => {
    const sql = [
      'CREATE TABLE "notes" ("id" text PRIMARY KEY, "body" text);',
      '--> statement-breakpoint',
      'ALTER TABLE "users" ADD COLUMN "nick" text;',
      'ALTER TABLE "users" ADD COLUMN "age" integer NOT NULL DEFAULT 0;',
      'CREATE INDEX CONCURRENTLY "users_nick_idx" ON "users" ("nick");',
    ].join('\n');
    expect(await migrationRule(mig(sql))).toEqual([]);
  });

  it('flags the -- contract marker', async () => {
    const reasons = await migrationRule(mig('-- contract\nSELECT 1;'));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatchObject({ rule: 'migration-sql', file: 'products/cite/engine/drizzle/0003_x.sql' });
    expect(reasons[0]?.detail).toMatch(/contract/i);
  });

  it('accepts the marker with extra spacing and a trailing note', async () => {
    expect(await migrationRule(mig('--   contract: drop old col\nSELECT 1;'))).toHaveLength(1);
  });

  it('does not treat other comments mentioning contract as the marker', async () => {
    expect(await migrationRule(mig('-- no contract here\nSELECT 1;'))).toEqual([]);
  });

  it.each([
    ['DROP TABLE', 'DROP TABLE "old";', /drop/i],
    ['lowercase drop column', 'alter table users drop column nick;', /drop/i],
    ['RENAME', 'ALTER TABLE users RENAME COLUMN a TO b;', /rename/i],
    ['SET NOT NULL', 'ALTER TABLE users ALTER COLUMN nick SET NOT NULL;', /not null/i],
    ['multi-line set not null', 'alter table users\n  alter column nick\n  set   not\n null;', /not null/i],
    ['CREATE INDEX', 'CREATE INDEX "i" ON "users" ("nick");', /concurrently/i],
    ['CREATE UNIQUE INDEX', 'create unique index i on users (nick);', /concurrently/i],
  ])('flags %s', async (_name, sql, detail) => {
    const reasons = await migrationRule(mig(sql));
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons.map((r) => r.detail).join(' ')).toMatch(detail);
  });

  it('does not flag CREATE INDEX CONCURRENTLY', async () => {
    expect(await migrationRule(mig('CREATE UNIQUE INDEX CONCURRENTLY i ON users (nick);'))).toEqual([]);
  });

  it('does not flag an index on a table created in the same migration', async () => {
    const sql = 'CREATE TABLE "notes" ("id" text);\nCREATE INDEX "notes_id_idx" ON "notes" ("id");';
    expect(await migrationRule(mig(sql))).toEqual([]);
  });

  it('still flags an index on a different, existing table', async () => {
    const sql = 'CREATE TABLE "notes" ("id" text);\nCREATE INDEX "u_idx" ON "users" ("id");';
    expect(await migrationRule(mig(sql))).toHaveLength(1);
  });

  it('ignores keywords inside line and block comments', async () => {
    const sql = '-- drop table x; rename; set not null\n/* DROP TABLE y;\n CREATE INDEX z ON t (a); */\nSELECT 1;';
    expect(await migrationRule(mig(sql))).toEqual([]);
  });

  it('ignores keywords inside string literals and quoted identifiers', async () => {
    const sql = `INSERT INTO t (a) VALUES ('drop table; -- not a comment');\nALTER TABLE t ADD COLUMN "drop" text;`;
    expect(await migrationRule(mig(sql))).toEqual([]);
  });

  it('does not match identifiers that merely contain a keyword', async () => {
    expect(await migrationRule(mig('ALTER TABLE t ADD COLUMN dropped_at timestamptz;\nALTER TABLE t ADD COLUMN renamed text;'))).toEqual([]);
  });

  it('only looks at SQL under a drizzle directory', async () => {
    const ctx = makeContext([
      { path: 'docs/notes/drop.sql', after: 'DROP TABLE x;' },
      { path: 'products/cite/engine/drizzle/meta/_journal.json', after: 'DROP' },
      { path: 'products/cite/engine/src/drizzle.sql', after: 'DROP TABLE x;' },
    ]);
    expect(await migrationRule(ctx)).toEqual([]);
  });

  it('matches nested and root drizzle dirs, case-insensitively on SQL content only', async () => {
    const ctx = makeContext([
      { path: 'drizzle/0001.sql', after: 'DROP TABLE a;' },
      { path: 'apps/auth/drizzle/sub/0002.sql', after: 'DROP TABLE b;' },
    ]);
    const reasons = await migrationRule(ctx);
    expect(reasons.map((r) => r.file).toSorted()).toEqual(['apps/auth/drizzle/sub/0002.sql', 'drizzle/0001.sql']);
  });

  it('flags a deleted migration', async () => {
    const reasons = await migrationRule(makeContext([{ path: 'a/drizzle/0001.sql', before: 'SELECT 1;' }]));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]?.detail).toMatch(/deleted migration/);
  });
});

describe('migrationRule: tokenizer hardening', () => {
  it('E-strings: a backslash-escaped quote does not end the string (real DROP stays visible)', async () => {
    // Postgres reads E'a\'' as the string a' and then runs the DROP.
    expect((await details("SELECT E'a\\'' ; DROP TABLE t; SELECT 'x';")).join()).toMatch(/DROP/);
    expect((await details("SELECT e'a\\'' ; DROP TABLE t; SELECT 'x';")).join()).toMatch(/DROP/);
  });

  it('E-strings: keywords inside the escaped string are masked', async () => {
    expect(await details("SELECT E'it\\'s; drop table x';")).toEqual([]);
  });

  it('E-strings: an escaped backslash does end the string', async () => {
    expect((await details("SELECT E'back\\\\'; DROP TABLE t;")).join()).toMatch(/DROP/);
  });

  it('plain strings: backslash is literal (standard_conforming_strings)', async () => {
    expect((await details("SELECT 'a\\'; DROP TABLE t; SELECT 'b';")).join()).toMatch(/DROP/);
  });

  it('E is only a prefix when it starts the token', async () => {
    // `ne'..'` is an identifier followed by a plain string; backslash is literal.
    expect((await details("SELECT ne'a\\'; DROP TABLE t; SELECT 'b';")).join()).toMatch(/DROP/);
  });

  it('dollar quotes: a quote inside $$..$$ cannot hide a following DROP', async () => {
    expect((await details("SELECT $$'$$; DROP TABLE t; SELECT $$'$$;")).join()).toMatch(/DROP/);
  });

  it('dollar quotes: keywords in a data string are masked, plain and tagged', async () => {
    expect(await details('SELECT $$ drop table x; rename $$;')).toEqual([]);
    expect(await details('SELECT $a$ $$ drop table x; $$ $a$;')).toEqual([]);
    expect(await details('SELECT $my_tag1$ drop table x; $my_tag1$;')).toEqual([]);
  });

  it('dollar quotes: a function body is re-scanned as executable code', async () => {
    expect(await details('CREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;')).toEqual([]);
    expect((await details('CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; DROP TABLE x; $$ LANGUAGE sql;')).join()).toMatch(/DROP/);
  });

  it('dollar quotes: a DO block is executed, so its body is scanned (strings included)', async () => {
    expect((await details('DO $$ BEGIN DROP TABLE x; END $$;')).join()).toMatch(/DROP/);
    expect((await details("DO $$ BEGIN EXECUTE 'DROP TABLE x'; END $$;")).join()).toMatch(/DROP/);
    expect((await details('do $body$ begin alter table t rename to u; end $body$ language plpgsql;')).join()).toMatch(/RENAME/);
    expect(await details("DO $$ BEGIN -- drop table x\n PERFORM 1; END $$;")).toEqual([]);
  });

  it('dollar quotes: $1 parameters and $ inside identifiers are fine', async () => {
    expect(await details('PREPARE p AS SELECT $1, $2;')).toEqual([]);
    expect(await details('ALTER TABLE t ADD COLUMN a$b text;')).toEqual([]);
  });

  it.each([
    ['unterminated $$', 'SELECT $$ never closed; DROP TABLE x;'],
    ['unterminated tagged dollar quote', 'SELECT $t$ body $u$;'],
    ['bare $', 'SELECT $x;'],
    ['lone $ before space', 'SELECT $ ;'],
    ['unterminated E-string', "SELECT E'abc\\';"],
    ['unterminated string', "SELECT 'abc;"],
    ['unterminated identifier', 'SELECT "abc;'],
    ['unterminated block comment', 'SELECT 1; /* open'],
    ['unparseable inside a DO body', "DO $$ BEGIN SELECT 'x; END $$;"],
  ])('high with "unparseable SQL" on %s', async (_name, sql) => {
    const reasons = await migrationRule(mig(sql));
    expect(reasons.map((r) => r.detail)).toContain('unparseable SQL');
    expect(reasons[0]).toMatchObject({ rule: 'migration-sql', file: 'products/cite/engine/drizzle/0003_x.sql' });
  });

  it('a lone CR ends a line comment (Postgres treats CR as a newline)', async () => {
    expect((await details('-- harmless\rDROP TABLE x;')).join()).toMatch(/DROP/);
  });

  it('the contract marker works after a CR too', async () => {
    expect((await details('SELECT 1;\r-- contract\rSELECT 2;')).join()).toMatch(/contract/);
  });

  it('block comments nest, as in Postgres', async () => {
    expect(await details('/* a /* b */ DROP TABLE x; */ SELECT 1;')).toEqual([]);
  });
});

describe('migrationRule: unreadable files and symlinks', () => {
  const file = 'products/cite/engine/drizzle/0003_x.sql';

  it('high when a changed migration has no content on the after side', async () => {
    const reasons = await migrationRule(makeContext([{ path: file, status: 'M', before: 'SELECT 1;' }]));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatchObject({ rule: 'migration-sql', file });
    expect(reasons[0]?.detail).toMatch(/could not read/);
  });

  it('high when reading the migration throws', async () => {
    const reasons = await migrationRule(makeContext([{ path: file, after: 'SELECT 1;', readThrows: true }]));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]?.detail).toMatch(/could not read/);
  });

  it.each([
    ['added symlink', { oldMode: undefined, newMode: '120000', status: 'A' as const }],
    ['regular file turned symlink', { oldMode: '100644', newMode: '120000', status: 'M' as const }],
    ['symlink turned regular file', { oldMode: '120000', newMode: '100644', status: 'M' as const }],
    ['deleted symlink', { oldMode: '120000', newMode: '000000', status: 'D' as const }],
    ['regular file turned submodule', { oldMode: '100644', newMode: '160000', status: 'M' as const }],
  ])('high on %s under a drizzle dir', async (_name, mode) => {
    for (const path of [file, 'products/cite/engine/drizzle/meta/_journal.json']) {
      const reasons = await migrationRule(
        makeContext([{ path, before: 'x', after: 'x', ...mode, ...(mode.status === 'D' ? { after: undefined } : {}) }]),
      );
      expect(reasons, path).toHaveLength(1);
      expect(reasons[0]).toMatchObject({ rule: 'migration-sql', file: path });
      expect(reasons[0]?.detail).toMatch(/symlink|type change/i);
    }
  });

  it('high when the drizzle directory itself is a symlink', async () => {
    const reasons = await migrationRule(makeContext([{ path: 'products/cite/engine/drizzle', newMode: '120000', after: '../elsewhere' }]));
    expect(reasons).toHaveLength(1);
  });

  it('a plain executable-bit change is not a type change; symlinks elsewhere are out of scope', async () => {
    expect(
      await migrationRule(makeContext([{ path: file, before: 'SELECT 1;', after: 'SELECT 1;', oldMode: '100644', newMode: '100755' }])),
    ).toEqual([]);
    expect(await migrationRule(makeContext([{ path: 'products/cite/engine/src/link.ts', after: 'x', newMode: '120000' }]))).toEqual([]);
  });
});

describe('migrationRule: new-table index exemption', () => {
  it('exempts an index on a table created (plainly) in the same file, bare or schema-qualified', async () => {
    expect(await details('CREATE TABLE "notes" ("id" text);\nCREATE INDEX i ON "notes" ("id");')).toEqual([]);
    expect(await details('CREATE TABLE "public"."notes" ("id" text);\nCREATE INDEX i ON "public"."notes" ("id");')).toEqual([]);
    expect(await details('create table public.notes (id text);\ncreate index i on public.notes (id);')).toEqual([]);
  });

  it('CREATE TABLE IF NOT EXISTS is not proof the table is new', async () => {
    const reasons = await details('CREATE TABLE IF NOT EXISTS "notes" ("id" text);\nCREATE INDEX i ON "notes" ("id");');
    expect(reasons.join()).toMatch(/CONCURRENTLY/);
  });

  it('a schema-qualified index target never matches a table created under another schema or bare', async () => {
    expect((await details('CREATE TABLE "notes" ("id" text);\nCREATE INDEX i ON "other"."notes" ("id");')).join()).toMatch(/CONCURRENTLY/);
    expect((await details('CREATE TABLE a.notes (id text);\nCREATE INDEX i ON b.notes (id);')).join()).toMatch(/CONCURRENTLY/);
  });

  it('a bare index target does not match a schema-qualified created table', async () => {
    expect((await details('CREATE TABLE a.notes (id text);\nCREATE INDEX i ON notes (id);')).join()).toMatch(/CONCURRENTLY/);
  });

  it('a table created inside a DO block is not proof either', async () => {
    const reasons = await details('DO $$ BEGIN CREATE TABLE n (id int); END $$;\nCREATE INDEX i ON n (id);');
    expect(reasons.join()).toMatch(/CONCURRENTLY/);
  });
});

const runGuardrails = (changes: Parameters<typeof makeContext>[0]) => guardrailsRule(makeContext(changes));

const turboJson = (json: { tags?: string[]; boundaries?: unknown; tasks?: unknown }) => JSON.stringify(json);

describe('guardrailsRule', () => {

  it.each([
    'tooling/risk/src/rules.ts',
    'tooling/risk/package.json',
    'tooling/mq/cmd/mq/main.go',
    'tooling/mq/go.mod',
    'mq.json',
    '.oxlintrc.json',
    'turbo.json',
    '.claude/settings.json',
    '.npmrc',
    '.pnpmfile.cjs',
    'pnpmfile.cjs',
    '.NPMRC',
    'products/x/.GitAttributes',
    '.Worktree.yml',
  ])('flags a change to %s', async (path) => {
    for (const change of [{ path, before: 'a', after: 'b' }, { path, after: 'b' }, { path, before: 'a' }]) {
      const reasons = await runGuardrails([change]);
      expect(reasons).toEqual([{ rule: 'guardrails', file: path, detail: expect.stringMatching(/control|guardrail/i) }]);
    }
  });

  it('does not flag lookalikes or unrelated tooling', async () => {
    expect(
      await runGuardrails([
        { path: 'tooling/scripts/src/dev-proxy.ts', after: 'x' },
        { path: 'tooling/risk-other/x.ts', after: 'x' },
        { path: 'tooling/mqx/x.go', after: 'x' },
        { path: 'products/cite/engine/mq.json', after: 'x' },
        { path: 'products/cite/.claude-notes.md', after: 'x' },
        { path: 'products/cite/.github-x/a.yml', after: 'x' },
        { path: 'docs/turbo.json.md', after: 'x' },
      ]),
    ).toEqual([]);
  });

  it('flags a nested .oxlintrc.json too (it can override the root config)', async () => {
    expect(await runGuardrails([{ path: 'products/cite/engine/.oxlintrc.json', after: '{}' }])).toHaveLength(1);
  });

  describe("a package's turbo.json", () => {
    const pkgTurbo = 'packages/core/x/turbo.json';

    it('flags changed tags', async () => {
      const reasons = await runGuardrails([{ path: pkgTurbo, before: turboJson({ tags: ['core'] }), after: turboJson({ tags: ['core', 'web'] }) }]);
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toMatchObject({ rule: 'guardrails', file: pkgTurbo });
      expect(reasons[0]?.detail).toMatch(/tags|boundaries/);
    });

    it('flags changed boundaries', async () => {
      const reasons = await runGuardrails([
        { path: pkgTurbo, before: turboJson({ boundaries: { tags: { a: { allow: ['b'] } } } }), after: turboJson({ boundaries: {} }) },
      ]);
      expect(reasons).toHaveLength(1);
    });

    it('flags tags added by a new file, or removed with a deleted one', async () => {
      expect(await runGuardrails([{ path: pkgTurbo, after: turboJson({ tags: ['core'] }) }])).toHaveLength(1);
      expect(await runGuardrails([{ path: pkgTurbo, before: turboJson({ tags: ['core'] }) }])).toHaveLength(1);
    });

    it('does not flag a task-only change, or a new/deleted file without tags or boundaries', async () => {
      expect(
        await runGuardrails([{ path: pkgTurbo, before: turboJson({ tags: ['core'], tasks: { build: {} } }), after: turboJson({ tags: ['core'], tasks: { build: { outputs: ['dist/**'] } } }) }]),
      ).toEqual([]);
      expect(await runGuardrails([{ path: pkgTurbo, after: turboJson({ tasks: {} }) }])).toEqual([]);
      expect(await runGuardrails([{ path: pkgTurbo, before: turboJson({ tasks: {} }) }])).toEqual([]);
    });

    it('does not flag tag key order or whitespace changes', async () => {
      expect(
        await runGuardrails([{ path: pkgTurbo, before: '{"tags":["a"],"boundaries":{"x":1,"y":2}}', after: '{\n "boundaries": {"y":2,"x":1},\n "tags": ["a"]\n}' }]),
      ).toEqual([]);
    });

    it('fails closed when it cannot read or parse either side of a modified file', async () => {
      for (const change of [
        { path: pkgTurbo, before: '{ nope', after: turboJson({}) },
        { path: pkgTurbo, before: turboJson({}), after: '{ // comment\n}' },
        { path: pkgTurbo, status: 'M' as const, before: turboJson({}) },
        { path: pkgTurbo, before: turboJson({}), after: turboJson({}), readThrows: true },
      ]) {
        const reasons = await runGuardrails([change]);
        expect(reasons).toHaveLength(1);
        expect(reasons[0]?.detail).toMatch(/could not read|unparseable/);
      }
    });

    it('also covers turbo.jsonc', async () => {
      expect(await runGuardrails([{ path: 'turbo.jsonc', before: 'a', after: 'b' }])).toHaveLength(1);
      expect(await runGuardrails([{ path: 'packages/core/x/turbo.jsonc', after: turboJson({ tags: ['core'] }) }])).toHaveLength(1);
    });

    it('case-folds the content-checked paths', async () => {
      expect(await runGuardrails([{ path: 'packages/core/x/Turbo.json', after: turboJson({ tags: ['core'] }) }])).toHaveLength(1);
      expect(await runGuardrails([{ path: 'Package.json', before: '{}', after: JSON.stringify({ scripts: { x: 'y' } }) }])).toHaveLength(1);
    });
  });
});

describe('path rules', () => {
  it('flags auth and billing changes, not siblings', async () => {
    const ctx = makeContext([
      { path: 'packages/platform/auth/src/session.ts', before: 'a', after: 'b' },
      { path: 'packages/platform/billing/index.ts', after: 'b' },
      { path: 'packages/platform/billing-ui/index.ts', after: 'b' },
      { path: 'packages/platform/logger/index.ts', after: 'b' },
      { path: 'products/cite/engine/src/auth/x.ts', after: 'b' },
    ]);
    const reasons = await authBillingRule(ctx);
    expect(reasons.map((r) => r.file)).toEqual([
      'packages/platform/auth/src/session.ts',
      'packages/platform/billing/index.ts',
    ]);
    expect(reasons.every((r) => r.rule === 'platform-auth-billing')).toBe(true);
  });

  it('flags deletions under auth too', async () => {
    const ctx = makeContext([{ path: 'packages/platform/auth/x.ts', before: 'a' }]);
    expect(await authBillingRule(ctx)).toHaveLength(1);
  });

  it('flags secrets changes', async () => {
    const ctx = makeContext([
      { path: 'ops/secrets/staging.enc.yaml', before: 'a', after: 'b' },
      { path: 'ops/stacks/x/main.tf', after: 'b' },
    ]);
    const reasons = await secretsRule(ctx);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatchObject({ rule: 'secrets', file: 'ops/secrets/staging.enc.yaml' });
  });
});

describe('infraStackRule', () => {
  it('defaults to high with "tofu plan not wired"', async () => {
    const ctx = makeContext([{ path: 'ops/stacks/shared/main.tf', after: 'x' }]);
    const reasons = await infraStackRule(ctx);
    expect(reasons).toEqual([
      { rule: 'infra-stack', file: 'ops/stacks/shared/main.tf', detail: 'tofu plan not wired' },
    ]);
  });

  it('ignores changes outside ops/stacks', async () => {
    expect(await infraStackRule(makeContext([{ path: 'ops/modules/x.tf', after: 'x' }]))).toEqual([]);
  });

  it('uses an injected plan reader: safe plan means no reason', async () => {
    const ctx = makeContext([{ path: 'ops/stacks/shared/main.tf', after: 'x' }], async () => ({
      destructive: false,
      detail: 'plan: 1 to add',
    }));
    expect(await infraStackRule(ctx)).toEqual([]);
  });

  it('uses an injected plan reader: destroy/replace is high, once per stack', async () => {
    const calls: string[] = [];
    const ctx = makeContext(
      [
        { path: 'ops/stacks/shared/a.tf', after: 'x' },
        { path: 'ops/stacks/shared/b.tf', after: 'x' },
        { path: 'ops/stacks/cite/main.tf', after: 'x' },
      ],
      async ({ stack }) => {
        calls.push(stack);
        return { destructive: stack === 'shared', detail: '1 to destroy' };
      },
    );
    const reasons = await infraStackRule(ctx);
    expect(calls.toSorted()).toEqual(['cite', 'shared']);
    expect(reasons.map((r) => r.file)).toEqual(['ops/stacks/shared/a.tf', 'ops/stacks/shared/b.tf']);
    expect(reasons[0]?.detail).toBe('1 to destroy');
  });

  it('fails closed when the plan reader throws', async () => {
    const ctx = makeContext([{ path: 'ops/stacks/x/main.tf', after: 'x' }], async () => {
      throw new Error('boom');
    });
    const reasons = await infraStackRule(ctx);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]?.detail).toMatch(/boom/);
  });
});

describe('parseMajor', () => {
  it.each([
    ['^1.2.3', 1],
    ['~2.0.0', 2],
    ['3.4.5', 3],
    ['=4.0.0', 4],
    ['v5.0.0', 5],
    ['>=6.1.0', 6],
    ['7.x', 7],
    ['8', 8],
    ['npm:other@^9.1.0', 9],
    ['1.2.3 || 2.0.0', 2],
    ['^0.4.1', 0],
    ['^10.0.0-beta.1', 10],
    ['npm:@s/p@^3.1.0', 3],
    ['npm:foo@2', 2],
  ])('%s -> %i', (range, major) => {
    expect(parseMajor(range)).toBe(major);
  });

  it.each(['workspace:*', 'workspace:^', '*', 'latest', 'next', 'github:a/b', '', 'file:../x', 'npm:@s/p', 'npm:foo'])(
    '%s -> undefined',
    (range) => {
      expect(parseMajor(range)).toBeUndefined();
    },
  );
});

const bumpWith = (before: Record<string, string>, after: Record<string, string>, section = 'dependencies') =>
  majorBumpRule(
    makeContext([{ path: 'packages/core/x/package.json', before: pkg(before, section), after: pkg(after, section) }]),
  );

describe('majorBumpRule', () => {

  it('flags a major bump with ^, ~ and exact ranges', async () => {
    for (const [a, b] of [['^1.4.0', '^2.0.0'], ['~1.4.0', '~2.0.1'], ['1.4.0', '2.0.0'], ['^1.4.0', '3.0.0']] as const) {
      const reasons = await bumpWith({ zod: a }, { zod: b });
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toMatchObject({ rule: 'major-bump', file: 'packages/core/x/package.json' });
      expect(reasons[0]?.detail).toContain('zod');
      expect(reasons[0]?.detail).toContain(b);
    }
  });

  it('does not flag minor, patch, same, or downgrade', async () => {
    expect(await bumpWith({ zod: '^1.4.0' }, { zod: '^1.5.0' })).toEqual([]);
    expect(await bumpWith({ zod: '^1.4.0' }, { zod: '1.4.1' })).toEqual([]);
    expect(await bumpWith({ zod: '^1.4.0' }, { zod: '^1.4.0' })).toEqual([]);
    expect(await bumpWith({ zod: '^2.4.0' }, { zod: '^1.4.0' })).toEqual([]);
  });

  it('ignores workspace: ranges on either side', async () => {
    expect(await bumpWith({ '@0xe8/x': 'workspace:*' }, { '@0xe8/x': 'workspace:^' })).toEqual([]);
    expect(await bumpWith({ y: '^1.0.0' }, { y: 'workspace:*' })).toEqual([]);
  });

  it('checks all dependency sections', async () => {
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      expect(await bumpWith({ a: '^1.0.0' }, { a: '^2.0.0' }, section)).toHaveLength(1);
    }
  });

  it('does not flag newly added or removed dependencies', async () => {
    expect(await bumpWith({}, { a: '^5.0.0' })).toEqual([]);
    expect(await bumpWith({ a: '^5.0.0' }, {})).toEqual([]);
  });

  it('does not flag a new or deleted package.json', async () => {
    const ctx = makeContext([
      { path: 'a/package.json', after: pkg({ x: '^9.0.0' }) },
      { path: 'b/package.json', before: pkg({ x: '^9.0.0' }) },
    ]);
    expect(await majorBumpRule(ctx)).toEqual([]);
  });

  it('works on any package.json in the tree, not root only', async () => {
    const ctx = makeContext([
      { path: 'products/cite/web/package.json', before: pkg({ react: '^18.3.0' }), after: pkg({ react: '^19.0.0' }) },
    ]);
    expect(await majorBumpRule(ctx)).toHaveLength(1);
  });

  it('reports one reason per bumped dependency', async () => {
    const reasons = await bumpWith({ a: '^1.0.0', b: '^1.0.0', c: '^1.0.0' }, { a: '^2.0.0', b: '^2.0.0', c: '^1.1.0' });
    expect(reasons.map((r) => r.detail.split(':')[0])).toEqual(['a', 'b']);
  });

  it('ignores non-package.json files and anything under node_modules', async () => {
    const ctx = makeContext([
      { path: 'a/package-lock.json', before: pkg({ x: '1.0.0' }), after: pkg({ x: '2.0.0' }) },
      { path: 'node_modules/x/package.json', before: pkg({ x: '1.0.0' }), after: pkg({ x: '2.0.0' }) },
    ]);
    expect(await majorBumpRule(ctx)).toEqual([]);
  });

  it('fails closed on invalid JSON, either side', async () => {
    for (const [before, after] of [['{ nope', '{ nope'], [pkg({ x: '^1.0.0' }), '{ nope'], ['{ nope', pkg({ x: '^1.0.0' })]] as const) {
      const reasons = await majorBumpRule(makeContext([{ path: 'a/package.json', before, after }]));
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toMatchObject({ rule: 'major-bump', file: 'a/package.json' });
      expect(reasons[0]?.detail).toMatch(/unparseable/);
    }
  });

  it('fails closed when a modified package.json cannot be read, or the read throws', async () => {
    for (const change of [
      { path: 'a/package.json', status: 'M' as const, before: pkg({ x: '^1.0.0' }) },
      { path: 'a/package.json', status: 'M' as const, after: pkg({ x: '^1.0.0' }) },
      { path: 'a/package.json', status: 'M' as const, before: pkg({}), after: pkg({}), readThrows: true },
    ]) {
      const reasons = await majorBumpRule(makeContext([change]));
      expect(reasons).toHaveLength(1);
      expect(reasons[0]?.detail).toMatch(/could not read/);
    }
  });
});

const bumpSections = (before: Record<string, Record<string, string>>, after: Record<string, Record<string, string>>) =>
  majorBumpRule(
    makeContext([
      { path: 'p/package.json', before: JSON.stringify({ name: 'p', ...before }), after: JSON.stringify({ name: 'p', ...after }) },
    ]),
  );

describe('majorBumpRule: sections, open ranges, aliases', () => {

  it('does not flag a dep that moves between sections with the same major', async () => {
    expect(await bumpSections({ devDependencies: { a: '^1.0.0' } }, { dependencies: { a: '^1.2.0' } })).toEqual([]);
    expect(await bumpSections({ dependencies: { a: '^1.0.0' } }, { peerDependencies: { a: '^1.0.0' } })).toEqual([]);
  });

  it('flags a dep that moves between sections and rises a major', async () => {
    const reasons = await bumpSections({ devDependencies: { a: '^1.0.0' } }, { dependencies: { a: '^2.0.0' } });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]?.detail).toContain('a: ^1.0.0 -> ^2.0.0');
  });

  it('keys by name across sections: a dep listed twice is compared on its highest major', async () => {
    expect(
      await bumpSections(
        { dependencies: { a: '^1.0.0' }, peerDependencies: { a: '^1.0.0' } },
        { dependencies: { a: '^1.1.0' }, peerDependencies: { a: '^1.0.0' } },
      ),
    ).toEqual([]);
    expect(
      await bumpSections(
        { dependencies: { a: '^1.0.0' }, peerDependencies: { a: '^1.0.0' } },
        { dependencies: { a: '^1.0.0' }, peerDependencies: { a: '^2.0.0' } },
      ),
    ).toHaveLength(1);
  });

  it.each(['*', 'latest', 'next', '>=1.0.0', '>1', 'x', '', 'github:a/b#main', 'git+https://x.test/r.git', 'https://x.test/a.tgz', 'file:../a', 'link:../a'])(
    'flags a parseable major turning into the open-ended or unparseable range %j',
    async (next) => {
      const reasons = await bumpSections({ dependencies: { a: '^1.0.0' } }, { dependencies: { a: next } });
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toMatchObject({ rule: 'major-bump', file: 'p/package.json' });
      expect(reasons[0]?.detail).toContain('a:');
      expect(reasons[0]?.detail).toMatch(/open-ended|unparseable/);
    },
  );

  it('does not flag bounded ranges or open ranges that were already unparseable', async () => {
    expect(await bumpSections({ dependencies: { a: '^1.0.0' } }, { dependencies: { a: '>=1.0.0 <2.0.0' } })).toEqual([]);
    expect(await bumpSections({ dependencies: { a: '^1.0.0' } }, { dependencies: { a: '1.x' } })).toEqual([]);
    expect(await bumpSections({ dependencies: { a: '*' } }, { dependencies: { a: '*' } })).toEqual([]);
    expect(await bumpSections({ dependencies: { a: '>=1.0.0' } }, { dependencies: { a: '>=1.0.0' } })).toEqual([]);
  });

  it('flags an open range newly added next to an existing bounded one', async () => {
    const reasons = await bumpSections(
      { dependencies: { a: '^1.0.0' } },
      { dependencies: { a: '^1.0.0' }, peerDependencies: { a: '*' } },
    );
    expect(reasons).toHaveLength(1);
  });

  it('still ignores workspace: on the after side', async () => {
    expect(await bumpSections({ dependencies: { a: '^1.0.0' } }, { dependencies: { a: 'workspace:*' } })).toEqual([]);
  });

  it('flags a changed npm: alias target', async () => {
    const reasons = await bumpSections({ dependencies: { a: 'npm:foo@^1.0.0' } }, { dependencies: { a: 'npm:bar@^1.0.0' } });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]?.detail).toMatch(/alias/);
    expect(reasons[0]?.detail).toContain('bar');
  });

  it('flags a plain dep turning into an alias of another package, and the reverse', async () => {
    expect(await bumpSections({ dependencies: { zod: '^3.0.0' } }, { dependencies: { zod: 'npm:evil@^3.0.0' } })).toHaveLength(1);
    expect(await bumpSections({ dependencies: { zod: 'npm:evil@^3.0.0' } }, { dependencies: { zod: '^3.0.0' } })).toHaveLength(1);
  });

  it('flags a scoped alias target change, but not a same-target minor change', async () => {
    expect(await bumpSections({ dependencies: { a: 'npm:@s/p@^1.0.0' } }, { dependencies: { a: 'npm:@s/q@^1.0.0' } })).toHaveLength(1);
    expect(await bumpSections({ dependencies: { a: 'npm:@s/p@^1.0.0' } }, { dependencies: { a: 'npm:@s/p@^1.4.0' } })).toEqual([]);
    expect(await bumpSections({ dependencies: { a: 'npm:foo@^1.0.0' } }, { dependencies: { a: 'npm:foo@^2.0.0' } })).toHaveLength(1);
  });

  it('treats an alias pointing at the dep own name as the plain dep', async () => {
    expect(await bumpSections({ dependencies: { zod: '^3.0.0' } }, { dependencies: { zod: 'npm:zod@^3.1.0' } })).toEqual([]);
  });
});
