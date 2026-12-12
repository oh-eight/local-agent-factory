export type Level = 'low' | 'high';

export interface Reason {
  /** Stable rule id, e.g. `migration-sql`. */
  rule: string;
  /** Repo-relative path the reason is about. */
  file: string;
  detail: string;
}

export interface Result {
  level: Level;
  reasons: Reason[];
}

/** Git status letters we care about (renames are reported as D + A). */
export type FileStatus = 'A' | 'M' | 'D';

export interface ChangedFile {
  path: string;
  status: FileStatus;
  /** Git file modes on each side (`100644`, `120000` symlink, `160000` submodule, `000000` absent), when known. */
  oldMode?: string;
  newMode?: string;
}

/**
 * Everything a rule may look at. `read` returns the file content at the start
 * (`before`, the prod side) or end (`after`, the candidate) of the range, or
 * `undefined` when the file does not exist on that side.
 */
export interface RuleContext {
  files: ChangedFile[];
  read: (side: 'before' | 'after', path: string) => Promise<string | undefined>;
  planReader: PlanReader;
}

export type Rule = (ctx: RuleContext) => Promise<Reason[]>;

export interface PlanResult {
  /** True when the plan has a destroy or replace (or cannot be trusted). */
  destructive: boolean;
  detail: string;
}

/**
 * Reads the `tofu plan` for one stack (`ops/stacks/<stack>`). Stubbed until
 * a real tofu plan reader is wired: the default flags every stack change as high.
 */
export type PlanReader = (input: { stack: string; files: string[] }) => Promise<PlanResult>;

/**
 * Optional second opinion on a diff the deterministic rules passed as low.
 * Escalate-only: it can raise low to high, never lower anything.
 *
 * NOTE: the candidate LLM layer (Jev) is undecided; nothing implements this
 * yet beyond the no-op default.
 */
export type Escalator = (input: {
  diff: string;
  files: string[];
  deterministic: Result;
}) => Promise<{ escalate: boolean; reasons: Reason[] }>;
