---
name: merge
description: Land a reviewed branch on main through the local merge queue. Risk-check, enqueue with mq, drive mq run, parse its JSON, bounce rejects to the bead. Use after review passes, when asked to "merge <branch>" or "enqueue <branch>". Only this skill enqueues.
---

# merge

Input: a branch with a `pass` review for its current head sha. Only `mq` advances `main`. Run from the main worktree (keep it on `main`, clean). If `mq` is not on PATH use `tooling/mq/bin/mq`; if that is missing, build it: `cd tooling/mq && go build -o bin/mq ./cmd/mq`.

## 1. Preconditions

- Code branch: `git rev-parse --verify refs/heads/<branch>^{commit}` must equal the review's `head_sha`. A new commit since the review means review again. No `pass`: stop. Do not merge `main` into the branch; mq merges and rejects on conflict.
- Docs-only branch (what merging it changes on `main` is only regular files under `docs/**`: blueprint, cut-list, plans, progress ticks; `node tooling/loop/src/loop.ts docs-check <branch>` decides it and prints its `head_sha`): it needs a reviewer `pass` for that head or the owner's explicit OK naming that sha. If the OK named no sha or a different one, show the owner the current head and ask again. Right before enqueue, `node tooling/loop/src/loop.ts docs-check <branch> <approved sha>`; `ok:false` (the branch moved, or now changes anything else): do not enqueue; it is a code branch that needs a reviewer `pass` for its current head, and tell the owner.
- Every enqueue is pinned: `--sha` is the head that passed review (code) or the approved sha (docs-only). With `requireSha` in `mq.json` (the example sets it), mq refuses an unpinned enqueue, refuses a sha the branch is not at, rejects at step `resolve` an entry whose branch has moved (or a queue line with no or a malformed pin), and otherwise merges exactly that commit.

## 2. Risk pre-check (informs, never blocks)

```bash
node tooling/risk/src/cli.ts --range refs/heads/main..refs/heads/<branch> --json     # {"level","reasons":[...]}
```

If the classifier is missing, treat as `high`. **High lands on `main`, but production deploy waits for the owner's sign-off.**

The orchestrator's `review-prep` output already carries this result (`risk`) and the diff path; reuse it when its `head_sha` is still the branch head (for high risk, the rerun below replaces it). A missing or `null` `risk`, or no JSON line at all, counts as `high`.

- **high:** rerun `node tooling/loop/src/review-prep.ts --bead <id> --branch <branch>` right before the spawn (a fresh diff file, not the one the reviewer read). Its `head_sha` must equal the head the reviewer passed, else review again; its `base_sha` must equal `git rev-parse --verify refs/heads/main^{commit}`, `owns_source` must be `bead` and `repo` must be the main checkout's real path, else stop and tell the owner; exit 1 bounces (orchestrator step 5); exit 2 or no JSON line: stop and tell the owner. Then spawn `security-reviewer` (its own spawn, never folded into the reviewer) with branch, head sha, worktree path, diff path and the classifier reasons; when a `security-reviewer` has already seen this bead, also the delta since the head it saw (`review-prep --bead <id> --branch <branch> --prev <that head_sha>`, its `delta_diff`) and its findings. Only a sha from your own spawn of that security-reviewer; if unsure, omit `--prev`. Never reuse the reviewer's delta for security: its base is a different head. A `blocker` finding bounces the bead (step 4, Rejected) and you stop. Otherwise continue and enqueue anyway.
- Never wait on the owner before enqueuing. Report to them after: branch, reasons, security findings, production held.

## 3. Enqueue and run

```bash
mq enqueue <branch> --sha <reviewed or approved head sha> --json     # {"branch","sha","position","alreadyQueued"}
mq run --json
```

When `pushCommand` is set, mq pushes in the background after each merge. Run `node tooling/loop/src/loop.ts push-mark` right before `mq run` (it prints `{"ok":true,"mark":N}`), and after it call `node tooling/loop/src/loop.ts await-push <N> <number of merged results>` once instead of watching `push.log`. It blocks up to 2 minutes until those pushes have their `[exit N]` lines, fetches, and prints `unpushed` (0 means pushed), `last_exit` and a redacted log tail. Any `ok:false` (a timeout, or `unpushed` above 0) or a non-zero `last_exit`: stop and tell the owner. Never force-push.

`run` exits 0 (all landed or skipped) or 1 (a branch was rejected or left queued). Stdout is one JSON: `{"results":[...],"casRetries":n,"error"?}`. Find your entry in `results[]` by `.branch` and `.sha` together (it may process others first, and an older entry of the same branch can come back rejected in the same run). Report any result that matches no entry you enqueued (a leftover or hand-written queue line) to the owner. Exit 2 with `{"error"}` (dirty main worktree, failed resume hook, interrupted, a sha the branch is not at): stop and tell the owner, change nothing. If mq rejects `--sha` or `requireSha` as unknown, its binary predates pinning: rebuild it (`cd tooling/mq && go build -o bin/mq ./cmd/mq`) and enqueue again; never enqueue unpinned. `mq status --json` shows queue and lock holder. The lock is `<git-common-dir>/mq/lock`; never delete it.

## 4. Outcomes by `status`

- **merged:** note `new`. First check `git rev-parse <new>^2` (mq always merges `--no-ff`) equals the sha you passed to `--sha` (the reviewer's `head_sha`, or the sha the owner's OK named), not the result's own `sha` field. For a docs-only branch also check `git diff --name-only --no-renames <base> <new>` is still only under `docs/` (main may have moved since docs-check). If either check fails: hold production, spawn `security-reviewer` on `<base>..<new>` and tell the owner. mq's `riskLevel` is authoritative: if `high` (even when the pre-check said low), spawn `security-reviewer` on `<base>..<new>` if not yet run, and tell the owner production is held, with `risk` reasons. Show `warnings` and a failed `postMerge` to the owner. Then `node tooling/loop/src/loop.ts land <id> <new>` (bd close + wt remove). A docs-only branch (step 1) has no bead: run `wt remove <branch>` only after `git merge-base --is-ancestor refs/heads/<branch> refs/heads/main` succeeds, otherwise keep the worktree and tell the owner. A code branch always goes through `land`. A docs-only branch that is skipped or rejected keeps its worktree; tell the owner.
- **rejected:** read `step` (`resolve`, `merge`, `install`, `verify`), `command`, `exitCode`, `output`. `resolve` with "moved since it was enqueued": the branch got commits after review; review its new head, then enqueue that sha. Otherwise bounce to the bead:
  ```bash
  bd unclaim <id>
  bd comment <id> "mq rejected at <step> (exit <code>): <one-line cause>. <output tail>"
  ```
  Merge conflict: the implementer merges `main` into its branch and re-runs verify. Install or verify red: it fixes that step. Then `review` again on the new head. Never edit the branch yourself.
- **skipped:** the branch is already in `main`. Close the bead.
- **requeued:** still queued after repeated CAS losses, so something else is moving `main`. Do not re-enqueue. Tell the owner.

## Never

Enqueue a code branch without a passing review, push, force anything, update `main` with git directly, or deploy to production.
