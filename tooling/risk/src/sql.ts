/**
 * Minimal SQL scanning for the migration rule. Not a parser: it tokenises just
 * enough of Postgres (comments, '..', E'..', "..", $tag$..$tag$) to remove
 * comments and mask literals, so keyword checks can't be fooled by them and a
 * quote in one kind of literal can't hide real code. Anything it can't
 * tokenise confidently is reported as `unparseable`, and the caller fails closed.
 */

export interface Body {
  /** Offsets of the literal's content (between the delimiters / quotes). */
  start: number;
  end: number;
  kind: 'dollar' | 'string' | 'estring';
}

export interface Scrubbed {
  /** Comments and quoted contents replaced by spaces / underscores. Same length as input. */
  masked: string;
  /** Comments replaced by spaces; quoted text kept (for reading table names). Same length as input. */
  clean: string;
  /** True when a quote, comment or `$` could not be tokenised with confidence. */
  unparseable: boolean;
  /** Dollar-quoted bodies and single-quoted string literals, in order. */
  bodies: Body[];
}

const IDENT_CHAR = /[A-Za-z0-9_$\u0080-￿]/;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

/** Replace everything except line breaks with `fill`, keeping offsets stable. */
const fillWith = (s: string, fill: string) => s.replace(/[^\r\n]/g, fill);

/**
 * `plainEscapes` scans plain '..' strings as if backslash escaped (what Postgres
 * does with standard_conforming_strings off). Used only to cross-check.
 */
export function scrub(sql: string, plainEscapes = false): Scrubbed {
  const n = sql.length;
  let masked = '';
  let clean = '';
  let unparseable = false;
  const bodies: Body[] = [];
  let i = 0;
  // Whether the previous source char was a plain (non-token) character.
  let plainPrev = false;

  const emit = (m: string, c: string) => {
    masked += m;
    clean += c;
  };

  while (i < n) {
    const c = sql[i] as string;
    const next = sql[i + 1];
    const prev = plainPrev ? (sql[i - 1] as string) : '';

    if (c === '-' && next === '-') {
      // Postgres ends a line comment at \n or \r.
      let stop = i;
      while (stop < n && sql[stop] !== '\n' && sql[stop] !== '\r') stop++;
      const chunk = fillWith(sql.slice(i, stop), ' ');
      emit(chunk, chunk);
      i = stop;
      plainPrev = false;
    } else if (c === '/' && next === '*') {
      // Block comments nest in Postgres.
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth--;
          j += 2;
        } else j++;
      }
      if (depth > 0) unparseable = true;
      const chunk = fillWith(sql.slice(i, j), ' ');
      emit(chunk, chunk);
      i = j;
      plainPrev = false;
    } else if (c === "'" || c === '"') {
      // `E'..'` (and only that) treats backslash as an escape.
      const estring = c === "'" && /[eE]/.test(prev) && !(i >= 2 && IDENT_CHAR.test(sql[i - 2] as string));
      const escapes = estring || (plainEscapes && c === "'");
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const ch = sql[j];
        if (escapes && ch === '\\') {
          j += 2;
        } else if (ch === c) {
          if (sql[j + 1] === c) j += 2;
          else {
            closed = true;
            break;
          }
        } else j++;
      }
      if (!closed) {
        unparseable = true;
        const rest = fillWith(sql.slice(i), ' ');
        emit(rest, rest);
        i = n;
      } else {
        const chunk = sql.slice(i, j + 1);
        if (c === "'") bodies.push({ start: i + 1, end: j, kind: estring ? 'estring' : 'string' });
        emit(c + fillWith(chunk.slice(1, -1), '_') + c, chunk);
        i = j + 1;
      }
      plainPrev = false;
    } else if (c === '$' && !IDENT_CHAR.test(prev)) {
      DOLLAR_TAG.lastIndex = i;
      const m = DOLLAR_TAG.exec(sql);
      if (m) {
        const delim = m[0];
        const close = sql.indexOf(delim, i + delim.length);
        if (close === -1) {
          unparseable = true;
          const rest = fillWith(sql.slice(i), ' ');
          emit(rest, rest);
          i = n;
        } else {
          const body = sql.slice(i + delim.length, close);
          bodies.push({ start: i + delim.length, end: close, kind: 'dollar' });
          emit(delim + fillWith(body, '_') + delim, delim + body + delim);
          i = close + delim.length;
        }
        plainPrev = false;
      } else if (next !== undefined && /[0-9]/.test(next)) {
        // Positional parameter ($1).
        emit(c, c);
        i++;
        plainPrev = true;
      } else {
        unparseable = true;
        emit(c, c);
        i++;
        plainPrev = true;
      }
    } else {
      emit(c, c);
      i++;
      plainPrev = true;
    }
  }
  return { masked, clean, unparseable, bodies };
}

/** True when a `-- contract` line comment appears anywhere on a line (trailing too). */
export function hasContractMarker(sql: string): boolean {
  return /--[ \t]*contract(?![\w-])/i.test(sql);
}

/** Decode a string literal's content the way Postgres would (`''`, and for E'..' backslash escapes). */
export function decodeLiteral(content: string, escapes: boolean): string {
  let out = '';
  let i = 0;
  while (i < content.length) {
    const c = content[i] as string;
    if (c === "'" && content[i + 1] === "'") {
      out += "'";
      i += 2;
    } else if (escapes && c === '\\') {
      const n = content[i + 1];
      if (n === undefined) break;
      const rest = content.slice(i + 2);
      let m: RegExpExecArray | null;
      if (/[bfnrt]/.test(n)) {
        // Real control chars: `\n` / `\r` end a `--` comment in the decoded body.
        out += ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[n];
        i += 2;
      } else if (n === 'x' && (m = /^[0-9a-fA-F]{1,2}/.exec(rest))) {
        out += String.fromCharCode(parseInt(m[0], 16));
        i += 2 + m[0].length;
      } else if (/[0-7]/.test(n) && (m = /^[0-7]{1,3}/.exec(content.slice(i + 1)))) {
        out += String.fromCharCode(parseInt(m[0], 8));
        i += 1 + m[0].length;
      } else if ((n === 'u' && (m = /^[0-9a-fA-F]{4}/.exec(rest))) || (n === 'U' && (m = /^[0-9a-fA-F]{8}/.exec(rest)))) {
        const cp = parseInt(m[0], 16);
        out += cp <= 0x10ffff ? String.fromCodePoint(cp) : ' ';
        i += 2 + m[0].length;
      } else {
        out += n;
        i += 2;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export interface Statement {
  /** Text to run keyword checks on. For `nested` statements strings are not masked. */
  text: string;
  /** Comment-free text with quoted names intact (for reading table names). */
  clean: string;
  /** Came from inside a DO block body: executed code, so scanned strings and all. */
  nested: boolean;
}

export interface Statements {
  statements: Statement[];
  unparseable: boolean;
}

/**
 * Scrub, then rescan with plain strings backslash-escaped. With
 * standard_conforming_strings off (set by this file, an earlier migration, or a
 * role/database default) Postgres reads `'a\''` differently, so if the two
 * scans disagree on where literals or comments end, fail closed.
 */
function scrubChecked(sql: string): Scrubbed {
  const sc = scrub(sql);
  if (!sc.unparseable && sql.includes('\\')) {
    const alt = scrub(sql, true);
    if (alt.unparseable || alt.masked !== sc.masked) sc.unparseable = true;
  }
  return sc;
}

const IS_DO = /^\s*do\b/i;
// Statements whose string / dollar-quoted bodies are code: DO blocks and function,
// procedure, trigger and rule definitions.
const EXECUTABLE = /^\s*(?:do\b|create\s+(?:or\s+replace\s+)?(?:constraint\s+|event\s+)?(?:function|procedure|trigger|rule)\b)/i;

function split(sc: Scrubbed, nested: boolean): Statements {
  const out: Statement[] = [];
  let unparseable = sc.unparseable;
  const { masked, clean } = sc;
  let start = 0;
  for (let i = 0; i <= masked.length; i++) {
    if (i !== masked.length && masked[i] !== ';') continue;
    const text = masked.slice(start, i);
    if (text.trim() !== '') {
      out.push({ text: nested ? clean.slice(start, i) : text, clean: clean.slice(start, i), nested });
      // Executable bodies are scanned as code, string literals included.
      if (EXECUTABLE.test(text)) {
        const isDo = IS_DO.test(text);
        for (const b of sc.bodies) {
          if (b.start < start || b.end > i) continue;
          const raw = clean.slice(b.start, b.end);
          // A plain string body decodes differently with standard_conforming_strings
          // off (`\n` becomes a newline that ends a `--` comment), so scan both readings.
          const bodies =
            b.kind === 'dollar'
              ? [raw]
              : b.kind === 'estring' || !raw.includes('\\')
                ? [decodeLiteral(raw, b.kind === 'estring')]
                : [decodeLiteral(raw, false), decodeLiteral(raw, true)];
          bodies.forEach((body, n) => {
            const inner = split(scrubChecked(body), true);
            out.push(...inner.statements);
            // Only flag unparseable bodies that are certainly code: DO blocks and dollar
            // quotes. The escape-mode reading (n > 0) only exists to catch a differential,
            // so it fails closed too.
            if (inner.unparseable && (isDo || b.kind === 'dollar' || n > 0)) unparseable = true;
          });
        }
      }
    }
    start = i + 1;
  }
  return { statements: out, unparseable };
}

/** Split on `;` outside comments and quotes; executable bodies are expanded. */
export function statements(sql: string): Statements {
  return split(scrubChecked(sql), false);
}

/** Identifier path pattern: `a`, `"A"`, `a."B"`, `"a"."b"`. */
const PART = '(?:"(?:[^"]|"")+"|[\\w$]+)';
export const IDENT_PATH = `${PART}(?:\\s*\\.\\s*${PART})*`;

/**
 * Canonical form of an identifier path: unquoted parts fold to lower case,
 * quoted parts keep their exact text (so `"notes"` equals `notes`, `"Notes"` does not).
 */
export function normaliseIdent(raw: string): string {
  const parts: string[] = [];
  for (const m of raw.matchAll(/"((?:[^"]|"")*)"|([^\s."]+)/g)) {
    parts.push(m[1] !== undefined ? m[1].replace(/""/g, '"') : (m[2] as string).toLowerCase());
  }
  return parts.join('\u0001');
}
