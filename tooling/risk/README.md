# risk classifier

Deterministic risk classifier. Given a git range `prod_sha..new_sha` it reads the diff itself and says `low` or `high`. High means a human signs off before production; everything else can auto-promote. It **fails closed**: anything it cannot read, parse or tokenise confidently is high.

```bash
node tooling/risk/src/cli.ts --range <a>..<b> [--json] [--repo <path>]
```

- stdout is always `{ "level": "low" | "high", "reasons": [{ "rule", "file", "detail" }] }`. `--json` is one line, otherwise pretty-printed.
- Exit 0 on success (low or high). Exit 1 on a runtime error (bad revision, not a repo, git failure): stderr has the message **and stdout carries a high result** with rule `classifier-error`, so a caller that only reads stdout still stops. Exit 2 on a usage error (no stdout).
- Revisions: two plain revisions joined by `..`. No whitespace, no `...`, no leading `-`, `^`, `!` or `:`. Both must resolve to a full commit id.
- Diffs run with `--ignore-submodules=none`, `--no-renames` (a move is a delete plus an add) and `--no-ext-diff`.

## Rules (`src/rules.ts`, `src/migration.ts`, `src/deps.ts`)

Each hit is one reason. Reason `rule` ids are in backticks.

### `migration-sql`: any file under a `drizzle/` directory

- `*.sql` (case-insensitive, any file name including `drizzle/.sql` or names with line breaks) is read from the after side and is high on:
  - a `-- contract` line comment anywhere on a line, trailing included
  - `DROP`, `RENAME`, `TRUNCATE`
  - `ALTER ... SET NOT NULL`
  - `ALTER [COLUMN] ... [SET DATA] TYPE`
  - `ADD COLUMN ... NOT NULL` without `DEFAULT` (serial and identity columns excepted)
  - `CREATE [UNIQUE] INDEX` without `CONCURRENTLY`, unless the same file plainly creates that table (`CREATE TABLE IF NOT EXISTS` is no proof; names compare exactly, with unquoted parts case-folded and quoted parts exact; a schema-qualified target never matches a bare one)
  - `EXECUTE` (dynamic SQL cannot be scanned). Not counted: `GRANT/REVOKE ... EXECUTE`, `ALTER DEFAULT PRIVILEGES`, and `CREATE TRIGGER ... EXECUTE FUNCTION|PROCEDURE`
  - SQL it cannot tokenise: unterminated `'`, `"`, `E'`, `$tag$` or `/*`, or a stray `$` (`unparseable SQL`)
  - any mention of `standard_conforming_strings` or `backslash_quote` (they change how Postgres reads string literals, here and in every later migration)
  - any `set_config` call or `U&` escaped identifier/string (either can hide a setting's name)
  - SQL whose literal or comment boundaries change when plain `'..'` strings are read with backslash escapes (what Postgres does with `standard_conforming_strings` off, whoever set it), reported as `unparseable SQL`
- The scanner understands `--` comments (ended by LF or CR), nested `/* */`, `'..'`, `E'..'` backslash escapes, `"..."`, and `$tag$..$tag$`. Comments and literals are masked, so a keyword inside one does not count and a quote in one cannot hide real code.
- Bodies of `DO`, `CREATE [OR REPLACE] FUNCTION|PROCEDURE|TRIGGER|RULE` (dollar-quoted or string, including `DO '..'` and `DO E'..'`, with E-string escapes decoded; a plain-string body containing a backslash is scanned under both decodings) are re-scanned as code with strings unmasked. Other strings stay masked.
- A deleted `.sql` migration, an unreadable one, any symlink / submodule / file-type change under `drizzle/`, and any file that is neither `*.sql` nor `drizzle/meta/*.json` are high.

### `platform-auth-billing`

Any change under `packages/platform/auth/` or `packages/platform/billing/`.

### `infra-stack`

Any change under `ops/stacks/<stack>/`, judged once per stack by an injectable `PlanReader`. The default reader is a stub that returns "destructive" with detail `tofu plan not wired`. A reader that throws is high. (Until you wire a real plan reader, every stack change is high.)

### `infra-modules-envs`

Any change under `ops/modules/` or `ops/envs/`. Always high, not plan-checked.

### `secrets`

Any change under `ops/secrets/`.

### `major-bump`

For every modified `package.json` (not under `node_modules`), plus an added one that replaces a deleted one with the same `name` (a package move). A brand-new package with no deleted namesake is not flagged.

- Sections compared one by one: `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`, `overrides`, `resolutions`, `pnpm.overrides` (nested npm overrides flattened). `workspace:` ranges are ignored.
- A range is compared by its **highest allowed major**: `^1.2` is 1, `>=1 <3` is 2, `<3.0.0` is 2, `<=3.1.0` is 3, `1.2.3 - 2.0.0` is 2, `||` takes the highest. A rise is high.
- Moving a dep to a new section (or adding it next to an existing one) is compared with what was installed before (`dependencies`, `devDependencies`, `optionalDependencies`). A `peerDependencies` range never raises that baseline.
- High when a parseable major becomes an open-ended or unparseable range (`*`, `latest`, tags, `>=`/`>` with no ceiling, git/url/file/link/`catalog:` specs), and when the previous range had no parseable major and the text changes at all.
- High when an `npm:` alias points at a different package (a plain dep turning into an alias of another package counts).
- High when `packageManager` changes manager or rises a major.
- Changes to the `catalog`, `catalogs` or `overrides` blocks of `pnpm-workspace.yaml` are high.
- A modified `package.json` that cannot be read or parsed is high. A `catalog:` reference counts as an opaque range: its text changing is high.
- **Known limit:** `^0.x` to `^0.y` is low. The spec compares majors only, and 0.x minors are breaking by semver convention, so a caller who cares should widen this rule.

### `guardrails`

Any change to the controls themselves: `tooling/risk/**`, `tooling/mq/**`, `mq.json`, `.oxlintrc.json` (any depth), root `turbo.json`/`turbo.jsonc`, `.claude/**` (any depth), `.github/**`, any `.sops.yaml`, `pnpm-workspace.yaml`, any `.worktree.yml`/`.worktree.yaml`, `.pnpmfile.{js,cjs,mjs}` or `.npmrc`, the `scripts` and `pnpm` block of the root `package.json`, and the `tags` / `boundaries` of any package's `turbo.json` (key order and whitespace ignored; unreadable or unparseable is high).

## Escalator seam (`src/classify.ts`)

`Escalator = ({ diff, files, deterministic }) => Promise<{ escalate, reasons }>`, called **only** when the deterministic level is low, escalate-only (it can raise low to high, never lower), default none. The input is a frozen deep copy. It fails closed to high (`escalator-error`) if it throws or takes longer than 30 s (`escalatorTimeoutMs`). The candidate LLM layer is undecided; nothing implements it yet.
