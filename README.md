# Agent workflow kit (from the-shed)

Spec-driven agent pipeline for Claude Code: an orchestrator cuts a milestone into tasks with disjoint file ownership, implementers build one task each in their own git worktree, a fresh-context reviewer passes or fails each diff, a risk classifier flags dangerous changes for a security reviewer, and a local merge queue (`mq`) is the only thing that advances `main`.

```
blueprint ──► cut-list ──► build (N in parallel) ──► review ──► merge ──► mq ──► main
 (human)      (beads)       implementer               reviewer   risk + security-reviewer
```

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
| `.claude/skills/merge/` | same | Risk pre-check, `mq enqueue` + `mq run`, bounce rejects to the bead. |
| `.claude/settings.json` | merge into yours | Permission allow/ask/deny lists the agents rely on (bd, wt, mq, git, pnpm). |
| `CLAUDE.workflow.md` | paste into `CLAUDE.md` | `## Agent workflow` block: owner, verify command, high-risk paths, etc. Every agent and skill reads this. |
| `tooling/mq/` | `tooling/mq/` | The merge queue. Go 1.25, stdlib only. Full docs in its README. |
| `tooling/risk/` | `tooling/risk/` | Deterministic risk classifier. Node 24 (runs `.ts` directly), no runtime deps. |
| `mq.json.example` | `mq.json` at repo root | mq config. Only needed if you're not on pnpm or paths differ. |
| `.worktree.yml` | repo root | `wt` config: worktrees in `.worktrees/`, runs `pnpm install` on create. |

## Install

1. **Beads** (`bd`, task graph): `brew install beads` (built against 1.3.4). Then once, in the main checkout: `bd init -p <prefix> --non-interactive --skip-agents --skip-hooks`.
2. **wt** (worktree CLI, https://github.com/bkildow/wt-cli): `go install github.com/bkildow/wt-cli/...@latest` or per its README. Copy `.worktree.yml`; change `setup:` if you're not on pnpm.
3. **mq**: `cd tooling/mq && go build -o bin/mq ./cmd/mq`, then put `bin/mq` on PATH or leave it (the `merge` skill falls back to `tooling/mq/bin/mq`). `go test ./...` should be green.
4. **Risk classifier**: needs Node 24+. Tests use vitest (`pnpm add -D vitest @types/node` in that package if you want them).
5. **rg** and **fd**: the skills use them.
6. `.gitignore`: add `.worktrees`, `tooling/mq/bin/`, and whatever `bd init` asks for.
7. Paste `CLAUDE.workflow.md` into `CLAUDE.md` and fill in the blanks. Create `docs/specs/`, `docs/adr/`, `docs/plans/`, `docs/progress/`.

## Adapting

- **Not pnpm?** Set `installCommand` / `verifyCommand` in `mq.json`, the commands in `CLAUDE.md`, `setup:` in `.worktree.yml`, and swap the `pnpm …` lines in `.claude/settings.json`.
- **Risk rules are the-shed's layout.** `tooling/risk/src/rules.ts` hard-codes `packages/platform/{auth,billing}/`, `ops/{stacks,modules,envs,secrets}/`, Drizzle migrations under `drizzle/`, and pnpm/turbo guardrail files. Edit `authBillingRule`, the `ops/` rules and `GUARDRAIL_PATHS` for your repo, or drop rules from the `rules` array. The tests in `test/rules.test.ts` assume those paths, so update them with the rules. The migration SQL scanner (Postgres) and dependency major-bump rule are generic.
- **No classifier?** Set `"riskCommand": ""` in `mq.json`: mq warns and treats every merge as low risk, so the security reviewer only runs when the `merge` pre-check flags something (and without the classifier it treats everything as high). Better to keep it and trim `rules` to `guardrailsRule` + `majorBumpRule`.
- **Docs-only branches** (`docs/**`) skip code review but still go through `mq`.
- Models and effort are in each agent's frontmatter (orchestrator/security: opus high; implementer: sonnet medium; reviewer: sonnet high).

## Not included (too coupled to the-shed)

- **The rest of the review checklist.** the-shed's `review` had items for `defineTool`, smoke cases in `products/<p>/worker/smoke/`, Analytics Engine points, Drizzle, Polar and Australian English. Those are now generic "Hard rules" / "Definition of done" checks that read your `CLAUDE.md`.
- **Release / rollback** (`pnpm ops release`, staging→production promotion, `release deploy … --confirm`). That's Cloudflare-Workers-specific ops tooling. Wire your own deploy into mq's `postMergeCommand` / `resumeCommand`.
- **The oxlint boundary plugin** (`tooling/oxlint-plugin-0xe8`). It encodes the-shed's `products/` / `packages/` import rules; write your own lint rules for your layout.
- **Unwritten skills** `ship`, `triage`, `new-product`: they were never written in the-shed either.
