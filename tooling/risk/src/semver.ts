export interface RangeInfo {
  /**
   * Highest major the range allows, taking `<`/`<=` ceilings and hyphen upper
   * ends into account (`>=1 <3` is 2). For an unbounded `>=1` it is the lower
   * bound's major, and `open` is set. `undefined` when there is no version.
   */
  major?: number;
  /** No upper bound, or not a version range at all (`*`, `latest`, `>=1`, git/url/file/link/catalog specs). */
  open: boolean;
  /** `workspace:` protocol: always ignored by callers. */
  workspace: boolean;
  /** The real package for an `npm:<name>@<range>` alias. */
  aliasOf?: string;
}

interface Version {
  major: number;
  /** Minor and patch are absent, `0` or wildcards-free zero: an exclusive ceiling here stops at the previous major. */
  zeroTail: boolean;
}

const isZero = (part: string | undefined) => part === undefined || part === '0';

function parseVersion(token: string): Version | undefined {
  const m = /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?/.exec(token);
  if (!m) return undefined;
  const rest = token.slice(m[0].length);
  if (rest !== '' && !/^[-+]/.test(rest)) return undefined;
  return { major: Number(m[1]), zeroTail: isZero(m[2]) && isZero(m[3]) && rest === '' };
}

interface AltInfo {
  major?: number;
  open: boolean;
}

function analyseAlternative(raw: string): AltInfo {
  const alt = raw.trim().replace(/(\^|~|[<>]=?|=)\s+/g, '$1');
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(alt);
  if (hyphen) {
    const lower = parseVersion(hyphen[1] as string);
    const upper = parseVersion(hyphen[2] as string);
    return lower && upper ? { major: upper.major, open: false } : { open: true };
  }
  const tokens = alt.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { open: true };
  const ceilings: number[] = [];
  const lowers: number[] = [];
  for (const tok of tokens) {
    const m = /^(\^|~|>=|>|<=|<|=)?(.*)$/.exec(tok) as RegExpExecArray;
    const v = parseVersion(m[2] as string);
    if (!v) return { open: true };
    switch (m[1]) {
      case '>=':
      case '>':
        lowers.push(v.major);
        break;
      case '<':
        ceilings.push(v.zeroTail ? Math.max(v.major - 1, 0) : v.major);
        break;
      case '<=':
        ceilings.push(v.major);
        break;
      default:
        ceilings.push(v.major);
        lowers.push(v.major);
    }
  }
  if (ceilings.length > 0) return { major: Math.min(...ceilings), open: false };
  return { major: Math.max(...lowers), open: true };
}

/**
 * Analyse a dependency range. Handles `^1.2.3`, `~1.2.3`, `1.2.3`, `=1`, `v1`,
 * `>=1`, `>=1 <3`, `1.2.3 - 2.0.0`, `1.x`, `npm:alias@^1` and `||` unions
 * (highest major wins, any open alternative makes the whole range open).
 * `^0.x` is major 0 (the spec compares majors only).
 */
export function analyseRange(range: string): RangeInfo {
  let r = range.trim();
  if (r.startsWith('workspace:')) return { open: false, workspace: true };
  let aliasOf: string | undefined;
  if (r.startsWith('npm:')) {
    const spec = r.slice(4);
    const at = spec.lastIndexOf('@');
    if (at > 0) {
      aliasOf = spec.slice(0, at);
      r = spec.slice(at + 1);
    } else {
      aliasOf = spec;
      r = '';
    }
  }
  let major: number | undefined;
  let open = false;
  for (const alt of r.split('||')) {
    const info = analyseAlternative(alt);
    if (info.major !== undefined && (major === undefined || info.major > major)) major = info.major;
    if (info.open) open = true;
  }
  return { ...(major !== undefined ? { major } : {}), open, workspace: false, ...(aliasOf !== undefined ? { aliasOf } : {}) };
}

/** Highest allowed major of a range, or `undefined` when there isn't a comparable one. */
export function parseMajor(range: string): number | undefined {
  return analyseRange(range).major;
}
