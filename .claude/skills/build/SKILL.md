---
name: build
description: Implement one bead in its own worktree. Claim the bead, wt add, failing test first, code, verify green, then report JSON. Use when an implementer is handed a bead id. Never enqueues or merges.
---

# build

Input: one bead id. One bead, one worktree, one branch. The project's verify and test commands are in `CLAUDE.md` under `## Agent workflow`.

## 1. Claim

```bash
bd show <id> --json                 # description, acceptance, design (owns), deps
bd update <id> --claim --json       # atomic; stop if someone else holds it
```

Read `CLAUDE.md`, the plan file, and the spec sections the bead cites. The `owns` list in the bead is your whole write scope.

## 2. Worktree

```bash
wt list                             # is t/<id> already there (re-spawn after a bounce)?
wt add t/<id>                       # no: create it (runs the .worktree.yml setup hooks)
WT="$(wt cd t/<id>)"                # use this absolute path (-C or cd) in every later command
cd "$WT" && git merge main          # start current; on a re-spawn this reuses the worktree
```

Re-spawned after a bounce: read the bead comments first (`bd show <id> --json`), fix what they name, keep the history.
Never work in the `main` worktree.

## 3. Test first

1. Write the tests named in the bead's acceptance field.
2. Run them with the project's scoped test command and confirm they fail for the right reason.
3. Commit the failing tests: `test(<scope>): <what>`.

## 4. Code

- Smallest change that passes. Follow every hard rule in `CLAUDE.md`.
- Anything `CLAUDE.md` lists under "Definition of done" (smoke cases, telemetry, migrations workflow) ships in this bead.
- Stop and report `blocked` if you need a file outside `owns`, or hit a **verify** or **open question** item.
- Commit small: `feat(<scope>): ...`, ending with the attribution trailer your session instructions give.

## 5. Verify

Run the verify command from the worktree root until green. Do not skip or weaken a check to get there. If it is red for a reason outside your files, report `blocked` with the failing step.

## 6. Report

```bash
bd note <id> "branch t/<id> @ <sha>, verify green"
```

Final message is only this JSON:

```json
{"bead":"<id>","branch":"t/<id>","head_sha":"<sha>","status":"ready_for_review","verify":"pass",
 "tests_added":["<path>"],"files_changed":["<path>"],
 "acceptance":[{"criterion":"<text>","met":true}],
 "risk_hints":["auth|billing|migration-contract|infra|secrets|dependency-major"],"notes":""}
```

`status` is `ready_for_review` or `blocked` (add `"blocked_on"`). Do not run `mq`, push, or close the bead. `review` comes next, then `merge`.
