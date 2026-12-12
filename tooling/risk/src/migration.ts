import { hasContractMarker, IDENT_PATH, normaliseIdent, statements, type Statement } from './sql.ts';
import type { ChangedFile, Reason, Rule } from './types.ts';
import { readSafe } from './util.ts';

const DRIZZLE_PATH = /(?:^|\/)drizzle(?:\/|$)/i;
const SQL_FILE = /\.sql$/i;
const META_JSON = /(?:^|\/)drizzle\/meta\/[^/]+\.json$/i;

const SYMLINK = '120000';
const SUBMODULE = '160000';

/** A symlink, submodule, or file-type change: content reads can't be trusted to be the migration. */
function isLinkOrTypeChange(f: ChangedFile): boolean {
  const { oldMode, newMode } = f;
  if (oldMode === SYMLINK || newMode === SYMLINK || oldMode === SUBMODULE || newMode === SUBMODULE) return true;
  return (
    oldMode !== undefined &&
    newMode !== undefined &&
    oldMode !== '000000' &&
    newMode !== '000000' &&
    oldMode.slice(0, 3) !== newMode.slice(0, 3)
  );
}

/** Top-level comma-separated clauses of a statement (parentheses respected). */
function clauses(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

const CONSTRAINT_WORDS = new Set(['constraint', 'primary', 'foreign', 'unique', 'check', 'exclude']);

function addsRequiredColumn(statement: Statement): boolean {
  if (!/^\s*alter\s+table\b/i.test(statement.text)) return false;
  return clauses(statement.text).some((c) => {
    const m = /\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([^\s,(]+)/i.exec(c);
    if (!m || CONSTRAINT_WORDS.has((m[1] as string).toLowerCase())) return false;
    return (
      /\bnot\s+null\b/i.test(c) && !/\bdefault\b/i.test(c) && !/\b(?:generated|serial|bigserial|smallserial)\b/i.test(c)
    );
  });
}

const COLUMN_TYPE_CHANGE = new RegExp(
  String.raw`^\s*alter\s+table\b[\s\S]*?\balter\s+(?:column\s+)?(?!column\b)${IDENT_PATH}\s+(?:set\s+data\s+)?type\b`,
  'i',
);
const CREATE_TABLE = new RegExp(String.raw`^\s*create\s+table\s+(?!if\b)(${IDENT_PATH})`, 'i');
const INDEX_TARGET = new RegExp(String.raw`\bon\s+(?:only\s+)?(${IDENT_PATH})`, 'i');

/** Read a matched identifier path from the masked text but return it from the unmasked text. */
function pathMatch(re: RegExp, s: Statement): string | undefined {
  const m = re.exec(s.text);
  if (!m?.[1]) return undefined;
  const at = m.index + m[0].length - m[1].length;
  return normaliseIdent(s.clean.slice(at, at + m[1].length));
}

/**
 * Migration SQL (any `*.sql` under a `drizzle/` directory). High on: a
 * `-- contract` marker, DROP, RENAME, TRUNCATE, ALTER ... SET NOT NULL, ALTER
 * COLUMN ... TYPE, ADD COLUMN ... NOT NULL without DEFAULT, CREATE INDEX without
 * CONCURRENTLY on an existing table, EXECUTE (dynamic SQL), unparseable SQL, an
 * unreadable or deleted migration, symlinks and unexpected files. Executable
 * bodies (DO, functions, procedures, triggers) are scanned with strings unmasked.
 */
export const migrationRule: Rule = async ({ files, read }) => {
  const reasons: Reason[] = [];
  for (const f of files) {
    if (!DRIZZLE_PATH.test(f.path)) continue;
    const add = (detail: string) => reasons.push({ rule: 'migration-sql', file: f.path, detail });

    if (isLinkOrTypeChange(f)) {
      add('symlink, submodule or type change under drizzle/');
      continue;
    }
    const isSql = SQL_FILE.test(f.path);
    if (f.status === 'D') {
      if (isSql) add('deleted migration');
      continue;
    }
    if (!isSql) {
      if (!META_JSON.test(f.path)) add('unexpected file under drizzle/ (not .sql or meta/*.json)');
      continue;
    }

    const sql = await readSafe(read, 'after', f.path);
    if (sql === undefined) {
      add('could not read migration');
      continue;
    }

    if (hasContractMarker(sql)) add('marked `-- contract`');

    const parsed = statements(sql);

    // These change how Postgres reads string literals (for this and every later
    // migration and query), so the scanner can't vouch for anything after them.
    // The setting's name can be hidden: set_config takes any expression, and U&".."
    // spells names in escapes. Checked on the raw file and on every statement,
    // decoded executable bodies included (an E'..' body can spell set\x5fconfig).
    const texts = [sql, ...parsed.statements.map((s) => s.clean)];
    const anyText = (re: RegExp) => texts.some((t) => re.test(t));
    if (anyText(/standard_conforming_strings|backslash_quote/i)) add('changes string escaping (standard_conforming_strings / backslash_quote)');
    if (anyText(/\bset_config\b/i)) add('calls set_config (setting name not checkable)');
    if (anyText(/\bu&["']/i)) add('uses U& escaped identifier or string');

    if (parsed.unparseable) add('unparseable SQL');

    // Tables plainly created at the top level of this very file are new, so
    // indexing them is safe. IF NOT EXISTS proves nothing, and neither does a
    // CREATE TABLE inside a DO block or function body.
    const created = new Set<string>();
    for (const s of parsed.statements) {
      if (s.nested) continue;
      const table = pathMatch(CREATE_TABLE, s);
      if (table) created.add(table);
    }

    const seen = new Set<string>();
    const once = (detail: string) => {
      if (!seen.has(detail)) {
        seen.add(detail);
        add(detail);
      }
    };
    for (const s of parsed.statements) {
      const t = s.text;
      if (/\bdrop\b/i.test(t)) once('contains DROP');
      if (/\brename\b/i.test(t)) once('contains RENAME');
      if (/\btruncate\b/i.test(t)) once('contains TRUNCATE');
      if (/\balter\b[\s\S]*\bset\s+not\s+null\b/i.test(t)) once('contains ALTER ... SET NOT NULL');
      if (COLUMN_TYPE_CHANGE.test(t)) once('contains ALTER COLUMN ... TYPE (column type change)');
      if (addsRequiredColumn(s)) once('contains ADD COLUMN ... NOT NULL without DEFAULT');

      // EXECUTE can't be scanned. Not dynamic SQL: privileges, and a trigger's EXECUTE FUNCTION.
      const topLevel = !s.nested;
      const privilege = topLevel && /^\s*(?:grant|revoke|alter\s+default\s+privileges)\b/i.test(t);
      const trigger = topLevel && /^\s*create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\b/i.test(t);
      const execute = trigger ? /\bexecute\b(?!\s+(?:function|procedure)\b)/i : /\bexecute\b/i;
      if (!privilege && execute.test(t)) once('contains EXECUTE (dynamic SQL)');

      const idx = /\bcreate\s+(?:unique\s+)?index\s+(concurrently\b)?/i.exec(t);
      if (idx && !idx[1]) {
        const table = s.nested ? undefined : pathMatch(INDEX_TARGET, s);
        // Exact match only: `a.t` never matches `t`, and `t` never matches `a.t`.
        if (!(table !== undefined && created.has(table))) once('CREATE INDEX without CONCURRENTLY on an existing table');
      }
    }
  }
  return reasons;
};
