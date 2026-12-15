# Agent workflow kit (from the-shed)

Spec-driven agent pipeline for Claude Code: an orchestrator cuts a milestone into tasks with disjoint file ownership, implementers build one task each in their own git worktree, a fresh-context reviewer passes or fails each diff, a risk classifier flags dangerous changes for a security reviewer, and a local merge queue (`mq`) is the only thing that advances `main`.

## How it flows

```mermaid
flowchart TD
    OWNER(["Owner"])

    subgraph PLAN["1. Plan"]
        BP["blueprint<br/>open questions into ADRs"]
        CL["cut-list<br/>plan + Beads graph,<br/>disjoint file ownership"]
    end

    subgraph BUILD["2. Build, in parallel"]
        IMP["implementer x N<br/>one bead, one worktree<br/>test first, verify green"]
    end

    subgraph REVIEW["3. Review"]
        OWN{"files inside<br/>owns?"}
        REV["reviewer<br/>fresh context, diff only"]
    end

    subgraph MERGE["4. Merge"]
        RISK{"risk<br/>classifier"}
        SEC["security-reviewer<br/>read-only, never approves"]
        Q["mq enqueue"]
    end

    subgraph MQ["5. mq run"]
        M1["merge onto main<br/>throwaway worktree"]
        M2["classify risk<br/>using main's classifier"]
        M3["install + verify"]
        M4["compare-and-swap main"]
    end

    MAIN[("main")]
    POST["push + postMerge<br/>(your deploy)"]
    SIGN(["owner signs off<br/>before production"])
    BOUNCE["bounce<br/>back to the bead"]

    OWNER --> BP --> CL -->|bd ready| IMP --> OWN
    OWN -->|yes| REV
    OWN -->|no| BOUNCE
    REV -->|pass| RISK
    REV -->|fail| BOUNCE
    RISK -->|low| Q
    RISK -->|high| SEC
    SEC -->|no blocker| Q
    SEC -->|blocker| BOUNCE
    Q --> M1 --> M2 --> M3 --> M4 --> MAIN --> POST
    M1 -->|conflict| BOUNCE
    M3 -->|red| BOUNCE
    M4 -.->|main moved: rebuild on new tip| M1
    MAIN -.->|riskLevel high| SIGN
    BOUNCE --> IMP

    classDef human fill:#fde68a,stroke:#b45309,color:#1f2937
    classDef agent fill:#dbeafe,stroke:#1d4ed8,color:#1f2937
    classDef gate fill:#fee2e2,stroke:#b91c1c,color:#1f2937
    classDef tool fill:#dcfce7,stroke:#15803d,color:#1f2937
    class OWNER,SIGN human
    class BP,CL,IMP agent
    class OWN,REV,RISK,SEC gate
    class Q,M1,M2,M3,M4,MAIN,POST tool
    class BOUNCE gate
```

Yellow is a human, blue is an agent doing work, red is a gate that can send work back, green is deterministic tooling.

| Step | Who | What it does | If it fails |
|---|---|---|---|
| **blueprint** | Owner + Claude, interactive | Resolves every **verify** / **open question** item in the milestone's spec into an ADR in `docs/adr/`. Nothing gets built past an unresolved item. | Orchestrator stops and asks the owner to run it. |
| **cut-list** | Orchestrator | Writes `docs/plans/<scope>-<milestone>.md` and a Beads epic: one bead per task, each with disjoint `owns` globs, named acceptance tests and dependencies. Lands as a docs branch through `mq`. | Overlapping ownership or open items: stop, tell the owner. |
| **build** | `implementer` × N (sonnet) | Orchestrator spawns one per ready bead (`bd ready`). Each claims its bead, makes a worktree (`wt add`), writes a failing test, writes the code, runs verify until green, then reports `ready_for_review`. | Needs a file outside `owns` or hits an open question: reports `blocked`. |
| **ownership check** | Orchestrator, deterministic | `tooling/loop/src/review-prep.ts` lists `main...<branch>` (no rename detection) against the bead's `owns` globs, and writes the full and round-delta diffs. | Any file outside `owns`: bounce. |
| **review** | `reviewer` (sonnet, no shell) | Fresh context. Gets the diff, `CLAUDE.md` and the checklist, never the implementer's reasoning. Returns pass/fail JSON pinned to the head sha. | `fail`: bounce with findings. |
| **risk pre-check** | `merge` skill + `tooling/risk` | Classifies `main..<branch>` as low or high (migrations, auth/billing, infra, secrets, major bumps, guardrail files). Informs, never blocks. | Classifier missing: treated as high. |
| **security review** | `security-reviewer` (opus, read-only) | Runs only on high risk. Line-by-line security and compliance pass. Never approves anything. | `blocker` finding: bounce. Otherwise enqueue anyway and report to the owner. |
| **mq run** | `tooling/mq` | Merges the branch onto `main` in a throwaway worktree, classifies it with the classifier from `main` (so a branch can't rewrite its own judge), runs install + verify, then compare-and-swaps `main`. | Conflict or red verify: rejected, bounce. `main` moved underneath: rebuild on the new tip. |
| **land** | `mq` | Syncs the main worktree, pushes in the background, runs `postMergeCommand` (your deploy). Orchestrator closes the bead and removes the worktree. | A failed hook is a warning: `main` already moved. |
| **sign-off** | Owner | High-risk merges land on `main`, but production waits for the owner. | — |

A **bounce** unclaims the bead and comments the findings on it, and the implementer picks it up again in the same worktree. After two bounces the orchestrator stops and tells the owner.

## What's in here

| Path | Drop it at | What |
|---|---|---|
| `.claude/agents/orchestrator.md` | same | Main-thread agent (`claude --agent orchestrator`). Plans, dispatches, merges. Never writes code. |
| `.claude/agents/implementer.md` | same | One bead, one worktree, test first. Loads `build`. |
| `.claude/agents/reviewer.md` | same | Read-only, fresh context, pass/fail JSON. Loads `review`. |
| `.claude/agents/security-reviewer.md` | same | Read-only, runs only on high-risk diffs. Never approves. |
| `.claude/skills/blueprint/` | same | Interactive: resolves **verify** / **open question** spec items into ADRs. Human-only (`disable-model-invocation`). |
| `.claude/skills/cut-list/` | same | Milestone → plan file + Beads epic with disjoint `owns` globs. |
| `.claude/skills/build/` | same | Implementer procedure. |
| `.claude/skills/review/` | same | Reviewer checklist. Add your project's items at the bottom. |
| `.claude/skills/merge/` | same | Risk pre-check, `mq enqueue --sha <reviewed head>` + `mq run`, bounce rejects to the bead. |
| `.claude/settings.json` | merge into yours | Permission allow/ask/deny lists the agents rely on (bd, wt, mq, git, pnpm). |
| `CLAUDE.workflow.md` | paste into `CLAUDE.md` | `## Agent workflow` block: owner, verify command, high-risk paths, etc. Every agent and skill reads this. |
| `tooling/mq/` | `tooling/mq/` | The merge queue. Go 1.25, stdlib only. Full docs in its README. |
| `tooling/risk/` | `tooling/risk/` | Deterministic risk classifier. Node 24 (runs `.ts` directly), no runtime deps. |
| `tooling/loop/` | `tooling/loop/` | Orchestrator helpers, one JSON line per call. `drive.sh` starts the orchestrator from the main worktree root after a preflight. `src/review-prep.ts`: ownership check, full and round-delta diff, head sha, worktree and risk in one call. `src/loop.ts`: `preflight`, `push-mark`, `await-push`, `docs-check`, `land`. Node 24, no runtime deps; uses `tooling/risk` for the risk level. |
| `gitattributes.example` | lines into `.gitattributes` | Optional `merge=union` for append-only barrel files. |
| `mq.json.example` | `mq.json` at repo root | mq config. Only needed if you're not on pnpm or paths differ. |
| `.worktree.yml` | repo root | `wt` config: worktrees in `.worktrees/`, runs `pnpm install` on create. |

## Install

1. **Beads** (`bd`, task graph): `brew install beads` (built against 1.3.4). Then once, in the main checkout: `bd init -p <prefix> --non-interactive --skip-agents --skip-hooks`.
2. **wt** (worktree CLI, https://github.com/bkildow/wt-cli): `go install github.com/bkildow/wt-cli/...@latest` or per its README. Copy `.worktree.yml`; change `setup:` if you're not on pnpm.
3. **mq**: `cd tooling/mq && go build -o bin/mq ./cmd/mq`, then put `bin/mq` on PATH or leave it (the `merge` skill falls back to `tooling/mq/bin/mq`). `go test ./...` should be green.
4. **Risk classifier**: needs Node 24+. Tests use vitest (`pnpm add -D vitest @types/node` in that package if you want them).
5. **rg** and **fd**: the skills use them. **Loop helpers** (`tooling/loop`): Node 24+, same test setup as the classifier.
6. `.gitignore`: add `.worktrees`, `tooling/mq/bin/`, and whatever `bd init` asks for.
7. Paste `CLAUDE.workflow.md` into `CLAUDE.md` and fill in the blanks. Create `docs/specs/`, `docs/adr/`, `docs/plans/`, `docs/progress/`.

## Running the loop (cost rules)

Observed in one project's runs: most of the waste was structural, not model choice.

- **Start from the main worktree root**: `tooling/loop/drive.sh` (any args go to `claude`). Claude Code only loads `.claude/agents` from the session's cwd; from anywhere else every subagent becomes a general-purpose stand-in carrying every connected MCP tool schema, on the wrong model. The orchestrator also runs `loop.ts preflight` and refuses general-purpose stand-ins.
- **Fresh spawn every round.** Never SendMessage or resume a subagent that has handed back: it re-reads its whole earlier context on every call.
- **Review and security review are separate spawns** with no `model` override; security runs only on high risk. A round-2+ reviewer gets `review-prep`'s delta diff plus the previous findings and reads the delta in full.
- **Bookkeeping through `tooling/loop`**: `review-prep` before each review, `push-mark`/`await-push` around `mq run` instead of polling `push.log`, `land` after a merge (refuses a sha not on `main` or a branch with unmerged commits).
- **Implementer self-check** (`build` step 5b) for the finding classes that cost the most rounds; append your project's own.
- **Barrel files** are shared files in `cut-list`; optionally `merge=union` (`gitattributes.example`).
- `tooling/loop` assumes the non-bare layout the kit ships (`git_dir: .git`, `main` checked out at the repo root). With a `.bare` layout, `drive.sh` and `preflight` refuse to run.
- The unattended loop prompts on every `tooling/loop` call until you add the allow rules below.
- `.claude/settings.json` ships no allow rule for `node tooling/loop/src/*`. `Bash(node tooling/loop/src/loop.ts *)` is safe to allow (`land` is stricter than the `bd close` / `wt remove` already allowed). Before allowing `review-prep.ts`, deny its test-only flags (`Bash(node tooling/loop/src/review-prep.ts *--owns*)`, `*--no-risk*`, `*--repo*`, `*--base*`): `--owns '**'` switches the ownership check off.
- The round delta has no state file: the orchestrator passes `--prev`, the head its last reviewer saw (taken only from its own spawn, never from bead comments), and `review-prep` refuses a base outside the branch's history.
- Known gap: diff files in `.worktrees/.scratch/` are written by `review-prep` and read later by the reviewers, and any running implementer (or a test or hook it runs) can overwrite them in between. Deny implementer writes to `.worktrees/.scratch` if your setup allows it; the merge skill regenerates the diff right before a security review.
- Known gap: a bead's `owns` is writable by the implementer (`bd update` is allowed). Closing that needs permissions the kit can't set for you: deny implementers `bd update --metadata/--design`, or snapshot `owns` at cut-list time.

## Adapting

- **Not pnpm?** Set `installCommand` / `verifyCommand` in `mq.json`, the commands in `CLAUDE.md`, `setup:` in `.worktree.yml`, and swap the `pnpm …` lines in `.claude/settings.json`.
- **Risk rules are the-shed's layout.** `tooling/risk/src/rules.ts` hard-codes `packages/platform/{auth,billing}/`, `ops/{stacks,modules,envs,secrets}/`, Drizzle migrations under `drizzle/`, and pnpm/turbo guardrail files. Edit `authBillingRule`, the `ops/` rules and `GUARDRAIL_PATHS` for your repo, or drop rules from the `rules` array. The tests in `test/rules.test.ts` assume those paths, so update them with the rules. The migration SQL scanner (Postgres) and dependency major-bump rule are generic.
- **No classifier?** Set `"riskCommand": ""` in `mq.json`: mq warns and treats every merge as low risk, so the security reviewer only runs when the `merge` pre-check flags something (and without the classifier it treats everything as high). Better to keep it and trim `rules` to `guardrailsRule` + `majorBumpRule`.
- **Docs-only branches** (`docs/**`) skip code review but still go through `mq`, pinned to the head sha the owner's OK named (`loop.ts docs-check`).
- **Every enqueue is pinned** (`mq enqueue <branch> --sha <reviewed head>`, `requireSha` in `mq.json`): a commit pushed after review is never merged; mq rejects the entry at `resolve` instead.
- Models and effort are in each agent's frontmatter (orchestrator/security: opus high; implementer: sonnet medium; reviewer: sonnet high).

## Not included (too coupled to the-shed)

- **The rest of the review checklist.** the-shed's `review` had items for `defineTool`, smoke cases in `products/<p>/worker/smoke/`, Analytics Engine points, Drizzle, Polar and Australian English. Those are now generic "Hard rules" / "Definition of done" checks that read your `CLAUDE.md`.
- **Release / rollback** (`pnpm ops release`, staging→production promotion, `release deploy … --confirm`). That's Cloudflare-Workers-specific ops tooling. Wire your own deploy into mq's `postMergeCommand` / `resumeCommand`.
- **The oxlint boundary plugin** (`tooling/oxlint-plugin-0xe8`). It encodes the-shed's `products/` / `packages/` import rules; write your own lint rules for your layout.
- **Unwritten skills** `ship`, `triage`, `new-product`: they were never written in the-shed either.
