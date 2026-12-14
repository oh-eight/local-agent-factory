---
name: review
description: Review one branch diff against the done-checklist and architecture boundaries, in fresh context, and output pass or fail JSON. Use for every implementer branch before merge, when asked to "review <branch>".
---

# review

Input from the orchestrator: branch, head sha, worktree path, diff file path, the bead's `owns` globs and acceptance text. You have no shell. You see the diff, `CLAUDE.md` (and the architecture doc it points to) and this checklist. Not the implementer's reasoning, notes or report.

## 1. Read the diff

Read the diff file in full. From round 2 on you also get a delta diff and the previous findings: read the delta in full, re-check each previous finding against it, and open the full diff only where the delta lacks context, or where a previous finding's file is missing from the delta (a fix that reverted the file to main drops it from the delta). Open touched files under the worktree path only when the diff lacks context (for example, to see whether a query is scoped to the user). Echo the given head sha in your verdict.

## 2. Checklist

Ownership is checked by the orchestrator, not you. Mark each item `pass`, `fail` or `na` with evidence (file and line). A docs-only diff is `na` on code items; check it against the specs and ADRs instead.

1. **Boundaries:** imports respect the layering rules in `CLAUDE.md` / the architecture doc. Pure domain code does no I/O.
2. **Tenant scoping:** every user-data query is scoped to the caller, no exceptions.
3. **Hard rules:** every rule listed under `## Hard rules` (or equivalent) in `CLAUDE.md` holds.
4. **Definition of done:** every item `CLAUDE.md` lists there is present for this change (smoke cases, telemetry, docs).
5. **Migrations:** schema source changed and migration generated; expand-only unless explicitly marked as a contract migration; no edits to applied migrations.
6. **Errors:** the project's error shape is used for tool and API errors.
7. **Logging:** the project logger, no stray `console.*` in server code, no secrets or PII in logs, errors or fixtures.
8. **Tests came with the change** and cover each criterion in the acceptance text; no skipped or weakened tests.
9. **Dependencies:** no dependency added that the acceptance text does not call for; runtime deps declared as runtime deps.
10. **Copy and numbers:** no invented numbers (assumptions labelled); copy follows the house style in `CLAUDE.md`.

Add project-specific items below this line as the repo grows:

<!-- 11. ... -->

## 3. Risk hints

Report any touch of the high-risk paths in `CLAUDE.md` (`## Agent workflow`), a contract migration or a major dependency bump in `risk_flags`. The classifier decides in `merge`; you only flag.

## 4. Output

Only this JSON, no prose:

```json
{"branch":"<b>","head_sha":"<sha>","verdict":"pass",
 "checks":[{"item":1,"result":"pass","evidence":"<file:line or why na>"}],
 "findings":[{"severity":"blocker","file":"<path>","line":0,"detail":"<what and the fix>"}],
 "risk_flags":[]}
```

`verdict` is `fail` if any check fails or any finding is `blocker` or `major`; otherwise `pass`. `minor` findings do not block. If you cannot read the whole diff, `fail` and say what is missing.
