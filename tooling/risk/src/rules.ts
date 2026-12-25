/**
 * The fixed high-risk list, plus the guardrails. Edit the paths for your repo.
 * Each rule is a pure function over a RuleContext; `rules` is the ordered list
 * classify() runs. See README.md for the full list.
 */
import { compareDocs, parseDoc, workspaceCatalogBlocks, type Doc } from './deps.ts';
import { migrationRule } from './migration.ts';
import { parseMajor } from './semver.ts';
import type { ChangedFile, PlanReader, Reason, Rule } from './types.ts';
import { canonical, readSafe } from './util.ts';

export { migrationRule, parseMajor };

/** Default plan reader: not wired yet, so every stack change is high. */
export const unwiredPlanReader: PlanReader = async () => ({
  destructive: true,
  detail: 'tofu plan not wired',
});

const under = (prefix: string) => (f: ChangedFile) => f.path.startsWith(prefix);

/** Any change under packages/platform/auth or packages/platform/billing. */
export const authBillingRule: Rule = async ({ files }) => {
  const reasons: Reason[] = [];
  for (const f of files) {
    for (const pkg of ['auth', 'billing']) {
      if (under(`packages/platform/${pkg}/`)(f)) {
        reasons.push({ rule: 'platform-auth-billing', file: f.path, detail: `change under packages/platform/${pkg}` });
      }
    }
  }
  return reasons;
};

/** Any change under ops/stacks, judged by the injected plan reader (stub: always high). */
export const infraStackRule: Rule = async ({ files, planReader }) => {
  const byStack = new Map<string, string[]>();
  for (const f of files) {
    if (!under('ops/stacks/')(f)) continue;
    const stack = f.path.slice('ops/stacks/'.length).split('/')[0] ?? '';
    byStack.set(stack, [...(byStack.get(stack) ?? []), f.path]);
  }
  const reasons: Reason[] = [];
  for (const [stack, paths] of byStack) {
    let destructive = true;
    let detail: string;
    try {
      ({ destructive, detail } = await planReader({ stack, files: paths }));
    } catch (err) {
      detail = `tofu plan failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (destructive) for (const file of paths) reasons.push({ rule: 'infra-stack', file, detail });
  }
  return reasons;
};

/** Any change under ops/modules or ops/envs: shared infra code, not plan-checked, so always high. */
export const infraModulesRule: Rule = async ({ files }) =>
  files
    .filter((f) => /^ops\/(?:modules|envs)\//.test(f.path))
    .map((f) => ({
      rule: 'infra-modules-envs',
      file: f.path,
      detail: `change under ops/${f.path.split('/')[1]} (not plan-checked)`,
    }));

/** Any change under ops/secrets. */
export const secretsRule: Rule = async ({ files }) =>
  files.filter(under('ops/secrets/')).map((f) => ({ rule: 'secrets', file: f.path, detail: 'change under ops/secrets' }));

const PACKAGE_JSON = /(?:^|\/)package\.json$/;
const NODE_MODULES = /(?:^|\/)node_modules\//;

/**
 * A major bump of any dependency in any package.json, compared per section with
 * the highest allowed major (so `>=1 <3` is 2). Also covers overrides,
 * resolutions, pnpm.overrides and packageManager, and catalog changes in
 * pnpm-workspace.yaml. Fails closed on unreadable or unparseable files, on
 * ranges that stop being comparable (`*`, git/url/file/link/catalog specs, or any
 * text change when the previous range had no major), on `npm:` alias target
 * changes, and on an added package.json that replaces a deleted one with the
 * same `name`. `workspace:` ranges are ignored. `^0.x` to `^0.y` is not a bump.
 */
export const majorBumpRule: Rule = async ({ files, read }) => {
  const reasons: Reason[] = [];
  const relevant = files.filter((f) => PACKAGE_JSON.test(f.path) && !NODE_MODULES.test(f.path));
  const addTo = (file: string) => (detail: string) => reasons.push({ rule: 'major-bump', file, detail });

  // Deleted package.json files by name, loaded only if something was added.
  let deleted: Map<string, Doc[]> | undefined;
  const loadDeleted = async () => {
    if (deleted) return deleted;
    deleted = new Map();
    for (const d of relevant.filter((f) => f.status === 'D')) {
      const text = await readSafe(read, 'before', d.path);
      const doc = text === undefined ? undefined : parseDoc(text);
      if (!doc) {
        addTo(d.path)(text === undefined ? 'could not read package.json' : 'unparseable package.json');
        continue;
      }
      if (doc.name) deleted.set(doc.name, [...(deleted.get(doc.name) ?? []), doc]);
    }
    return deleted;
  };

  for (const f of relevant) {
    const add = addTo(f.path);
    if (f.status === 'D') continue;
    const [beforeText, afterText] = await Promise.all([
      f.status === 'A' ? Promise.resolve('{}') : readSafe(read, 'before', f.path),
      readSafe(read, 'after', f.path),
    ]);
    if (beforeText === undefined || afterText === undefined) {
      add('could not read package.json');
      continue;
    }
    const after = parseDoc(afterText);
    const before = parseDoc(beforeText);
    if (!before || !after) {
      add('unparseable package.json');
      continue;
    }
    const priors = f.status === 'A' ? (after.name ? ((await loadDeleted()).get(after.name) ?? []) : []) : [before];
    for (const prior of priors) for (const detail of compareDocs(prior, after)) add(detail);
  }

  for (const f of files) {
    if (f.path !== 'pnpm-workspace.yaml') continue;
    const [beforeText, afterText] = await Promise.all([
      f.status === 'A' ? Promise.resolve('') : readSafe(read, 'before', f.path),
      f.status === 'D' ? Promise.resolve('') : readSafe(read, 'after', f.path),
    ]);
    if (beforeText === undefined || afterText === undefined) {
      addTo(f.path)('could not read pnpm-workspace.yaml');
    } else if (workspaceCatalogBlocks(beforeText) !== workspaceCatalogBlocks(afterText)) {
      addTo(f.path)('pnpm-workspace.yaml catalog/catalogs/overrides changed');
    }
  }
  return reasons;
};

const GUARDRAIL_PATHS = [
  /^tooling\/risk\//,
  /^tooling\/mq\//,
  /^tooling\/loop\//,
  /(?:^|\/)\.gitattributes$/,
  /^mq\.json$/,
  /(?:^|\/)\.oxlintrc\.json$/,
  /^turbo\.jsonc?$/,
  /(?:^|\/)\.claude\//,
  /^\.github\//,
  /(?:^|\/)\.sops\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  // Run code or redirect installs: worktree setup hooks, pnpm hooks, registry/script config.
  /(?:^|\/)\.worktree\.ya?ml$/,
  /(?:^|\/)\.?pnpmfile\.(?:c?js|mjs)$/,
  /(?:^|\/)\.npmrc$/,
];
const PACKAGE_TURBO = /\/turbo\.jsonc?$/;

/** A canonical string of just the named top-level keys of a JSON file; `null` if unparseable. */
function pick(text: string, keys: string[]): string | null {
  try {
    const json: unknown = JSON.parse(text);
    if (typeof json !== 'object' || json === null || Array.isArray(json)) return null;
    return canonical(Object.fromEntries(keys.map((k) => [k, (json as Record<string, unknown>)[k]])));
  } catch {
    return null;
  }
}

/**
 * Any change to the controls themselves: the classifier, the merge queue, lint
 * and boundary config, Claude and GitHub config, SOPS config, the workspace
 * file, worktree setup hooks, .pnpmfile, .npmrc, and the root package.json
 * `scripts` and `pnpm` block. A package's turbo.json only counts
 * when its `tags` or `boundaries` change (the root one always counts).
 */
export const guardrailsRule: Rule = async ({ files, read }) => {
  const reasons: Reason[] = [];
  for (const f of files) {
    const add = (detail: string) => reasons.push({ rule: 'guardrails', file: f.path, detail });
    // Case-folded: a case-insensitive filesystem (macOS) reads .NPMRC as .npmrc.
    const lower = f.path.toLowerCase();
    if (GUARDRAIL_PATHS.some((re) => re.test(lower))) {
      add('change to a control (guardrail) file');
      continue;
    }
    const keys = PACKAGE_TURBO.test(lower) ? ['tags', 'boundaries'] : lower === 'package.json' ? ['scripts', 'pnpm'] : undefined;
    if (!keys) continue;
    const label = lower === 'package.json' ? 'root package.json scripts/pnpm' : 'package turbo.json tags/boundaries';

    const [before, after] = await Promise.all([
      f.status === 'A' ? Promise.resolve('{}') : readSafe(read, 'before', f.path),
      f.status === 'D' ? Promise.resolve('{}') : readSafe(read, 'after', f.path),
    ]);
    if (before === undefined || after === undefined) {
      add(`could not read ${label}`);
      continue;
    }
    const a = pick(before, keys);
    const b = pick(after, keys);
    if (a === null || b === null) add(`unparseable ${label}`);
    else if (a !== b) add(`change to ${label} (a control)`);
  }
  return reasons;
};

export const rules: Rule[] = [
  migrationRule,
  authBillingRule,
  infraStackRule,
  infraModulesRule,
  secretsRule,
  majorBumpRule,
  guardrailsRule,
];
