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

Re-spawned after a bounce (a fresh spawn each round): read the bead comments first (`bd show <id> --json`), fix what they name, keep the history. Read only what the findings point at, not the whole plan again.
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

## 5b. Self-check before handing back

A handful of finding classes make up most blocker/major review findings, and each one costs a full review round. Check the ones your diff touches and say in `notes` which you checked:

1. **Spend and quota caps:** every new paid or metered call checks its cap before the call, with a non-zero estimate; a missing estimate is refused, never treated as free. Cap windows (the "day") come from the configured timezone, never the process's local time.
2. **PII in fixtures:** recorded fixtures carry no real names, handles or profile URLs. Locate without printing the matches: `rg -c --pcre2 '(@[A-Za-z0-9_]{3,}|/(?:users?|u|user)/[A-Za-z0-9_-]+|(?:x|twitter|github|reddit)\.com/[A-Za-z0-9_-]+|alt="[A-Z][a-z]+ [A-Z][a-z]+")' <your changed fixture paths>`, then scrub with a replacement pass (`rg --passthru -r '<placeholder>'` into the file, or a script) that never prints the original values. Names outside these shapes still need a read of the fixture.
3. **Red first:** the new tests failed before the code (rework rounds too). Put the failing run's test names in `red_first`.
4. **Authz on new routes and tools:** every new or changed HTTP route, RPC or agent/MCP tool states who may call it and enforces it the same way on every transport.
5. **SSRF and fetches:** network access to a user-, model- or source-supplied URL goes through the project's guarded fetch (scheme and host allow-list, private-range block, redirect checks); no raw `fetch` of such a URL.
6. **Sandbox and egress:** code that runs untrusted or generated work never widens its sandbox (network, mounts, env, writable paths).

Projects append their own top finding classes here (with the paths they apply to) as review history shows them.

Keep tool output small, since every result is re-read on every later call: `rg -l` or `rg -m 5` before full matches, `sed -n '<a>,<b>p'` over `cat` of a whole file, and `pnpm verify 2>&1 | tail -40` (rerun the failing step alone for detail).

## 6. Report

```bash
bd note <id> "branch t/<id> @ <sha>, verify green"
```

Final message is only this JSON:

```json
{"bead":"<id>","branch":"t/<id>","head_sha":"<sha>","status":"ready_for_review","verify":"pass",
 "tests_added":["<path>"],"files_changed":["<path>"],
 "acceptance":[{"criterion":"<text>","met":true}],
 "risk_hints":["auth|billing|migration-contract|infra|secrets|dependency-major"],
 "red_first":["<test name that failed first>"],"notes":"<self-check classes checked>"}
```

`status` is `ready_for_review` or `blocked` (add `"blocked_on"`). Do not run `mq`, push, or close the bead. `review` comes next, then `merge`.
