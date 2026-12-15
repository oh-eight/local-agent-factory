# mq: local merge queue

`mq` lands reviewed branches on local `main`, one at a time, behind a lock. Only `mq` advances `main`; the remote is a push-only backup.

Go 1.25, standard library only, macOS and Linux.

```bash
go build -o bin/mq ./cmd/mq
go test ./...
```

## Commands

```text
mq enqueue [<branch>] [--sha <sha>] [--json]
                                 add a branch to the FIFO (default: the current branch);
                                 --sha pins the entry to that commit (see Pinned entries)
mq run [--json]                  resume hook, then process the queue until it is empty
mq status [--json]               queue, lock holder, most recent results
```

Exit codes: `0` ok, `1` a branch was rejected or left queued, `2` error (usage, dirty main worktree, untracked-file clash, failed resume hook or main worktree sync, interrupted). With `--json`, stdout is one JSON document and nothing else; progress goes to stderr (and the live output of verify and friends is only streamed in human mode).

Run `mq` from any worktree. State lives in `<git rev-parse --git-common-dir>/mq/`, which every worktree of the repo shares:

| Path | What |
| --- | --- |
| `queue` | FIFO, one branch per line |
| `lock` | `flock`ed for the duration of each branch; holds `{pid, branch, since}` while taken. The kernel drops it if mq dies. |
| `queue.lock` | short-lived lock around queue edits, so `enqueue` works while `run` is mid-verify |
| `hook.lock` | `flock`ed through each post-merge hook (and recovery), so hooks from concurrent `mq run` processes never overlap and run in merge order |
| `pending-merge.json` | `{branch, entry, base, new, result}` (`entry` is the queue line, `<branch> <sha>` when pinned; absent in records from before pinning), written just before `update-ref` and deleted once the merge is recorded and its hook has run. Present at the start of a run means mq died in between (see Crash recovery). |
| `results/<name>.json` | outcome of the last attempt. `<name>` is the branch name encoded as below. Re-enqueueing a branch deletes its old result. |
| `push.log`, `push.log.1` | output of the background push, each run ending in `[exit N]`; rotated to `.1` past 256 KiB |

**Result file names.** Flat directory, one file per branch. Every byte of the branch name except `[A-Za-z0-9_-]` is percent-encoded as `%XX` (so `/` is `%2F` and `.` is `%2E`), then `.json` is appended: `foo` is `foo.json`, `t/0001-b-mq` is `t%2F0001-b-mq.json`, `foo.json/bar` is `foo%2Ejson%2Fbar.json`. The encoding is injective, has no separators and no leading dot, so names can't collide or escape the directory (the code also asserts the path sits directly in `results/`). If the encoding is longer than 180 bytes it becomes the first 150 bytes + `~` + 16 hex of the SHA-256 of the name. `mq run` prints the path of a rejection's result file, and every result carries its own `branch` field. Branch names must pass `git check-ref-format --branch` and exist as `refs/heads/<name>` before they are queued or processed (a hand-edited queue file is validated again at run time and rejected at step `resolve`).

## What `mq run` does

1. Takes the lock and runs the **resume hook** (if configured), then releases. A failing hook aborts the run (exit 2): nothing merges while an interrupted rollout is unresolved.
2. For the head of the queue: take the lock, check the main worktree is clean, read the `main` tip (`base`).
3. If the branch is already contained in `main`: status `skipped`, dequeued (an existing `merged` result is not overwritten by a skipped duplicate).
4. Throwaway worktree at `base` (`<main worktree>/.worktrees/.mq/current`, removed afterwards), `git merge --no-ff`. Any merge failure (conflict) rejects at step `merge`.
5. **Risk classifier**, straight after the merge commit exists and **before any branch code runs** (install, verify). It must not be controllable by the branch it classifies, so:
   - It runs from a second throwaway worktree checked out at `base` (`.worktrees/.mq/base`), never from the merged tree. The merged tree is passed in as `--repo` (`{repo}`), the range as `{base}..{new}`.
   - Its existence is checked against base: `git cat-file -e <base>:<riskScript>`. A branch that rewrites or deletes `tooling/risk/**` changes nothing: the base copy still runs.
   - Missing at base (bootstrap only, before it has landed): warn, treat as `low`. Present at base but crashing, exiting non-zero or printing invalid output: `high` (fail safe), with a `classifier-error` reason.
   - Never rejects.
6. `installCommand`, then `verifyCommand`, in the merged worktree. Non-zero rejects at step `install` or `verify`.
7. **Pre-flight**: for every path *added* in `base..new` (renames count as an add of the target), if it already exists in the main worktree (untracked, or ignored, or a file where a directory is needed) and that worktree has `main` checked out, mq stops with an error (exit 2), names the paths, and leaves the branch queued. The checkout update would otherwise fail halfway, after `main` moved.
8. **CAS**: `git update-ref refs/heads/main <new> <base>` (after writing `pending-merge.json`). If `main` moved meanwhile, the branch **stays at the head of the queue** and is rebuilt on the new tip (not rejected). After `maxCasRetries` losses in one run the branch gets status `requeued`, stays queued, and the run stops (exit 1): something other than mq is moving `main`.
9. Success: sync the main worktree (below), record the result, dequeue, take `hook.lock`, remove the throwaway worktree, **release the run lock**, start `pushCommand` detached in the background, run `postMergeCommand` (synchronously, still holding `hook.lock`, so releases happen in merge order across processes), delete `pending-merge.json`. From the CAS onward nothing is cancellable: SIGINT, SIGTERM and SIGHUP (which mq handles) cannot leave a merge half-recorded; the hook runs to completion (or its timeout).

Rejections write `results/<name>.json` with `step`, `command`, `exitCode` and `output` (tail: last 150 lines or 32 KiB). Merges write one too, with `base`, `new`, `riskLevel`, `risk` and any `warnings`. A failing post-merge hook is recorded under `postMerge` and in `warnings`; it is not a rejection, `main` already moved.

### Pinned entries

`mq enqueue <branch> --sha <sha>` pins the entry: the sha must be a full 40-hex commit and the branch must point at it right now. The queue line becomes `<branch> <sha>`. When mq reaches the entry it rejects it at step `resolve` (nothing of the branch runs, `main` does not move) if the branch has moved since, and otherwise merges exactly that commit, so the merge commit's second parent is the pinned sha. The result carries it as `sha`. With `"requireSha": true` in `mq.json`, an unpinned enqueue is refused. Re-enqueueing the same branch at the same sha while it waits is a no-op; a different sha is a separate entry (the older one is rejected when its turn comes, since the branch has moved).

### Duplicate enqueue

Enqueueing a branch that is waiting is a no-op. Enqueueing a branch that is being processed *right now* (it holds the lock) appends a second entry, because the run in flight may have read the old tip: after the first pass lands, the second builds the new commits (or is `skipped` if there are none).

### Crash recovery

If mq dies after `update-ref` but before the bookkeeping, the next `mq run` (after the resume hook, under both locks) finds `pending-merge.json`. If `main` contains its `new` commit, mq finishes the job: brings the main worktree up to date, writes the result (with a warning saying so), dequeues the branch, runs the post-merge hook and deletes the file. The hook is therefore at-least-once: make it idempotent. If `main` does not contain `new`, the crash was before `update-ref`; the record is discarded and the branch is still queued. An unreadable file stops the run with instructions. Recovery happens before the clean-worktree check, because a crash leaves the main worktree stale.

### The main worktree

`update-ref` moves the `main` ref without touching any checkout. So:

- **Keep the main worktree on `main`, and clean.** `mq run` refuses (exit 2, branches stay queued) if it has uncommitted changes to tracked files. Untracked files are fine.
- After advancing `main`, if the main worktree has `main` checked out, mq brings its index and files up to date with `git read-tree -m -u <base> <new>` (still under the lock). If it is on another branch, mq leaves it alone (`sync: "skipped"`); the clean check still applies.
- A failed sync is loud: the result records `sync: "failed: ..."`, `mq run` prints the error and exits 2 (the merge itself is real and the hook still runs).
- Nobody edits files there. Work in a worktree (`wt add <branch>`).

## Config: `mq.json`

Optional, at the root of the main worktree (not versioned per branch; it is read before any worktree exists). Absent keys keep their defaults. Unknown keys are an error. Setting a command to `""` disables it where noted.

```json
{
  "mainBranch": "main",
  "workDir": "",
  "installCommand": "pnpm install --frozen-lockfile",
  "verifyCommand": "pnpm verify",
  "riskCommand": "node tooling/risk/src/cli.ts --repo {repo} --range {base}..{new} --json",
  "riskScript": "tooling/risk/src/cli.ts",
  "pushCommand": "git push origin main",
  "postMergeCommand": "",
  "resumeCommand": "",
  "maxCasRetries": 5,
  "stepTimeoutSeconds": 1800
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `mainBranch` | `main` | Branch mq advances. |
| `workDir` | `<main worktree>/.worktrees/.mq` | Where the throwaway worktree goes. Relative paths resolve against the main worktree. |
| `installCommand` | `pnpm install --frozen-lockfile` | Runs in the throwaway worktree before verify (a fresh checkout has no `node_modules`). `""` skips. |
| `verifyCommand` | `pnpm verify` | Must exit 0. Required. |
| `riskCommand` | see above | Prints `{ "level": "low" \| "high", "reasons": [...] }` on stdout. Runs with cwd at a worktree of `base`, so relative script paths resolve against trusted code. The classifier CLI must accept `--repo <dir>` (where to read the git objects and diff) and `--range`. |
| `riskScript` | `tooling/risk/src/cli.ts` | Path that must exist **at base** (`git cat-file -e base:<path>`) for the classifier to run; otherwise warn and treat as low. `""` skips the check. |
| `pushCommand` | `git push origin main` | Started detached in the main worktree after a merge, output in `push.log`. `""` disables. |
| `postMergeCommand` | `""` | Runs in the main worktree after the lock is released. Hook your deploy here. |
| `resumeCommand` | `""` | Runs once at the start of every `mq run`, under the lock (e.g. resume an interrupted rollout). |
| `maxCasRetries` | `5` | CAS losses tolerated per branch per run. |
| `stepTimeoutSeconds` | `1800` | Applies to install, verify, risk, resume and post-merge commands. On expiry or cancellation the whole process group gets SIGTERM, a 3 s grace, then SIGKILL. Exit code 124. `0` means no timeout. The 30 minute default is an assumption. Plain git calls separately get a fixed 120 s timeout. |

Commands run through `sh -c`. In `install`, `verify`, `risk`, `push` and `postMerge` commands, `{base}` and `{new}` (shas) are substituted; `riskCommand` also gets `{repo}` (the merged tree, shell-quoted; mq refuses it unless it is an absolute path under `workDir`). The risk command additionally gets `MQ_REPO`. There is **no `{branch}` placeholder**: a branch name spliced into a shell command is an injection risk (`$(...)` is a legal ref name). Use `$MQ_BRANCH`; a config that still contains `{branch}` is an error.

### Environment for commands

Every command gets `MQ_BRANCH`, `MQ_BASE` (main tip merged onto), `MQ_NEW` (merge commit), `MQ_MAIN_ROOT` and `MQ_COMMON_DIR`. The post-merge hook also gets:

- `MQ_SHA`: the new `main` sha
- `MQ_RISK_LEVEL`: `low` or `high`
- `MQ_RISK_JSON`: the classifier output verbatim (compacted)

`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and `GIT_PREFIX` are stripped from the environment so mq works when started from a git hook.

## `--json` shapes

`mq enqueue --json`: `{ "branch", "sha"?, "position", "alreadyQueued" }`

`mq status --json`: `{ "queue": [ "<branch>" or "<branch> <sha>" ], "lock": { "held", "pid", "branch", "since" }, "results": [ ...newest first, at most 20 ] }`

`mq run --json`: `{ "resume"?: {command, exitCode, output}, "results": [ Result ], "casRetries": n, "error"?: "..." }`

`Result`: `{ branch, sha?, status: merged | rejected | skipped | requeued, step?, command?, exitCode?, output?, base?, new?, riskLevel?, risk?, warnings?, attempts?, startedAt, finishedAt, sync?, postMerge? }`

Failing step names: `resolve` (branch vanished, or moved since it was pinned), `merge`, `install`, `verify`. The `merge` skill reads `step` and `output` and bounces the branch back to its bead.

## Tests

`go test ./...` builds temp git repos with fake verify, classifier and hook scripts. Covered: happy path with FIFO order and a clean main worktree, merge-conflict reject, red-verify reject, CAS loss (main moved mid-verify, re-queued at head, then lands; retry cap), queue shared across linked worktrees, dirty main worktree refusal, risk missing/high/crashing, post-CAS work surviving cancellation, crash recovery of `pending-merge.json` (and stale records), branch-name validation and collision-free result names, untracked-file pre-flight, loud sync failure, `{branch}` rejection and `{repo}` containment, duplicate enqueue while in flight, hook serialisation across two concurrent runs, push log exit/rotation, process-group timeout/SIGKILL escalation and the orphaned-pipe exit code, classifier run from base (a branch that rewrites or deletes it still gets the base verdict, one that adds it while base lacks it is warn + low, classify runs before install/verify), resume hook ordering and failure, background push to a bare remote, status lock holder, config defaults and typos, and the `--json` CLI.
