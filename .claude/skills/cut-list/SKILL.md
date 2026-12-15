---
name: cut-list
description: Turn a blueprinted milestone into a Beads graph of tasks with disjoint file ownership, named acceptance tests and dependencies, plus the plan file. Use after blueprint, when asked to "cut" or "split" a milestone into tasks, or when the orchestrator starts a milestone.
---

# cut-list

Input: `<scope> <milestone>` (e.g. `billing M1`). Output: `docs/plans/<scope>-<milestone>.md`, a Beads epic with child beads, and `docs/progress/<scope>.md`.

## 1. Preconditions

- The spec's items for this milestone have ADRs (see `blueprint`). Any open **verify** or **open question** left: stop, tell the owner.
- `bd where` shows a database (it resolves from linked worktrees; if not, set `BEADS_DIR=<main checkout>/.beads`). If there is none, stop and ask the owner to run once in the main checkout: `bd init -p <prefix> --non-interactive --skip-agents --skip-hooks` (prefix from `CLAUDE.md`, `## Agent workflow`). Check `git status` is clean after, and that no agent or hook files appeared.
- Work in a docs worktree: `wt add docs/<slug>`. Never edit the main worktree.
- Read the milestone's acceptance criteria, the architecture doc `CLAUDE.md` points to, and `<scope>`'s own `CLAUDE.md` if it has one.

## 2. Split

- One task = one worktree = one branch = one reviewable diff. Prefer a task that one Sonnet can finish in a sitting.
- **Disjoint ownership.** Each task lists the paths it owns (globs: `**` crosses directories, `*` and `?` stay inside one). No path appears in two tasks. Shared files (root manifest, lockfile, build config) go to exactly one task, or to a first "wiring" task the others depend on.
- **Barrel files** (`index.ts` re-export lists and similar append-only registries) count as shared files: no two beads of the same wave own one. Give each barrel to one wiring bead that depends on the beads it exports, or have beads export through their own module path. An append-only barrel can also get `merge=union` in `.gitattributes` (see `gitattributes.example`); mq's verify catches a duplicate export.
- Follow the repo's package layout: usually one task per layer or surface per feature.
- Name the failing tests each task starts with, one per acceptance criterion it covers. Every criterion of the milestone maps to at least one task.
- Label tasks that touch the high-risk paths (`CLAUDE.md`, `## Agent workflow`) `effort:high`.
- Order by dependency: schema and domain before services before UI and CLI.

## 3. Write the plan

`docs/plans/<scope>-<milestone>.md`: goal, task table (id placeholder, title, owns, tests, depends on), risks, what is human-bound. Keep it under one page.

## 4. Create the beads

```bash
EPIC=$(bd create "<scope> <milestone>" -t epic -l <scope>,<milestone> --spec-id docs/plans/<scope>-<milestone>.md --silent)
T1=$(bd create "<title>" -t task --parent $EPIC -l <scope>,<milestone> \
  --description "<what and why, spec section refs>" \
  --acceptance "<test names and criteria>" \
  --design "owns: <glob>, <glob>" \
  --metadata '{"owns":["<glob>"]}' --silent)
T2=$(bd create "<title>" -t task --parent $EPIC --deps "blocked-by:$T1" ... --silent)
bd link <task> <blocker>        # extra edge later: <blocker> blocks <task>
```

Check: `bd graph $EPIC`, `bd ready --parent $EPIC --json` (only unblocked first tasks appear). Write the real bead ids back into the plan table.

## 5. Progress file

Create `docs/progress/<scope>.md` if missing, with the milestone's acceptance criteria as `- [ ]` lines, each tagged with its bead id.

## 6. Finish

Commit plan and progress on the docs branch: `docs(<scope>): cut-list <milestone>`. It is docs-only, so `merge` can enqueue it after the owner's OK, which covers the head sha you report (`node tooling/loop/src/loop.ts docs-check <branch>`). Report the branch head sha, the epic id, task count, and the ready set. Do not start building.
