/**
 * package.json dependency comparison for the major-bump rule. Pure: takes two
 * parsed documents and returns one detail string per problem found.
 */
import { analyseRange } from './semver.ts';

type Ranges = Map<string, string>;

export interface Doc {
  name?: string;
  sections: Map<string, Ranges>;
  packageManager?: string;
}

const PACKAGE_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;
/** Sections that end up installed. peerDependencies are a constraint on the consumer, not a baseline. */
const INSTALLED = ['dependencies', 'devDependencies', 'optionalDependencies'];
const MOVABLE = new Set<string>(PACKAGE_SECTIONS);

function flatten(into: Ranges, key: string | undefined, value: unknown): void {
  if (typeof value === 'string') {
    if (key !== undefined && !analyseRange(value).workspace) into.set(key, value);
  } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) {
      // npm nested overrides: `{ "a": { ".": "1", "b": "2" } }` means a, and a>b.
      flatten(into, k === '.' ? key : key === undefined ? k : `${key}>${k}`, v);
    }
  }
}

function section(json: Record<string, unknown>, path: string[]): Ranges {
  let cur: unknown = json;
  for (const p of path) cur = typeof cur === 'object' && cur !== null ? (cur as Record<string, unknown>)[p] : undefined;
  const out: Ranges = new Map();
  if (typeof cur === 'object' && cur !== null && !Array.isArray(cur)) {
    for (const [k, v] of Object.entries(cur)) flatten(out, k, v);
  }
  return out;
}

export function parseDoc(text: string): Doc | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined;
  const o = json as Record<string, unknown>;
  const sections = new Map<string, Ranges>();
  for (const s of PACKAGE_SECTIONS) sections.set(s, section(o, [s]));
  sections.set('overrides', section(o, ['overrides']));
  sections.set('resolutions', section(o, ['resolutions']));
  sections.set('pnpm.overrides', section(o, ['pnpm', 'overrides']));
  return {
    ...(typeof o.name === 'string' && o.name !== '' ? { name: o.name } : {}),
    sections,
    ...(typeof o.packageManager === 'string' ? { packageManager: o.packageManager } : {}),
  };
}

const target = (name: string, range: string) => analyseRange(range).aliasOf ?? name;

/** Compare one range with the ranges it replaces (same section, or the installed baseline after a move). */
function compare(name: string, where: string, prev: string[], next: string): string | undefined {
  const ni = analyseRange(next);
  const prevTargets = new Set(prev.map((p) => target(name, p)));
  if (!prevTargets.has(target(name, next))) {
    return `${name}: npm alias target changed to ${target(name, next)} (${prev[0]} -> ${next}, ${where})`;
  }
  let best: { range: string; major: number } | undefined;
  for (const p of prev) {
    const major = analyseRange(p).major;
    if (major !== undefined && (best === undefined || major > best.major)) best = { range: p, major };
  }
  if (!best) {
    // Nothing to compare against: any change in the range text is high.
    return prev.includes(next) ? undefined : `${name}: ${prev[0]} -> ${next} (${where}, previous range had no parseable major)`;
  }
  if (ni.major !== undefined && ni.major > best.major) return `${name}: ${best.range} -> ${next} (${where})`;
  if ((ni.open || ni.major === undefined) && !prev.includes(next)) {
    return `${name}: ${best.range} -> ${next} (${where}, open-ended or unparseable range)`;
  }
  return undefined;
}

/** `pnpm@10.1.0+sha512...` -> { manager: 'pnpm', major: 10 } */
function manager(spec: string): { manager: string; major: number } | undefined {
  const m = /^([^@\s]+)@(\d+)(?:[.+-]|$)/.exec(spec);
  return m ? { manager: m[1] as string, major: Number(m[2]) } : undefined;
}

export function compareDocs(before: Doc, after: Doc): string[] {
  const out: string[] = [];
  for (const [sectionName, nextRanges] of after.sections) {
    const prevRanges = before.sections.get(sectionName);
    for (const [name, next] of nextRanges) {
      const prev = prevRanges?.get(name);
      let detail: string | undefined;
      if (prev !== undefined) {
        detail = compare(name, sectionName, [prev], next);
      } else if (MOVABLE.has(sectionName)) {
        // Newly in this section: a move (or an addition next to an existing dep). Compare
        // against what was installed before; peer ranges never raise that baseline.
        const baseline = INSTALLED.flatMap((s) => {
          const r = before.sections.get(s)?.get(name);
          return r === undefined ? [] : [r];
        });
        if (baseline.length > 0) detail = compare(name, sectionName, baseline, next);
      }
      if (detail) out.push(detail);
    }
  }
  if (before.packageManager !== undefined && after.packageManager !== undefined && before.packageManager !== after.packageManager) {
    const a = manager(before.packageManager);
    const b = manager(after.packageManager);
    if (a && (!b || b.manager !== a.manager || b.major > a.major)) {
      out.push(`packageManager: ${before.packageManager} -> ${after.packageManager}`);
    }
  }
  return out;
}

/**
 * The `catalog`, `catalogs` and `overrides` blocks of a pnpm-workspace.yaml,
 * comments and blank lines removed. Not a YAML parser: top-level keys only.
 */
export function workspaceCatalogBlocks(text: string): string {
  const blocks: string[] = [];
  let inside = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').replace(/\s+$/, '');
    if (line === '') continue;
    if (!/^\s/.test(line) && !line.startsWith('-')) inside = /^["']?(?:catalog|catalogs|overrides)["']?\s*:/.test(line);
    if (inside) blocks.push(line);
  }
  return blocks.join('\n');
}
