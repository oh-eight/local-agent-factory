<!-- Paste these sections into your repo's CLAUDE.md and fill in the <...> bits.
     The agents and skills read `## Agent workflow` for every project-specific value. -->

## Agent workflow

- Owner (signs off on high-risk changes, answers blueprint questions): <name>
- Beads prefix: <prefix>
- Install: `pnpm install --frozen-lockfile`
- Verify (must be green before review): `pnpm verify`
- Scoped tests: `pnpm turbo run test --affected` (or `pnpm --filter <pkg> test`)
- Architecture / boundaries doc: <path, e.g. docs/specs/ARCHITECTURE.md>
- High-risk paths (risk classifier + `effort:high` beads): <e.g. src/auth/**, src/billing/**, migrations/**, infra/**>
- Compliance checklist (security-reviewer, blueprint): <e.g. DPA, subprocessors, data region; or "none">

Start the loop with `tooling/loop/drive.sh` from the main checkout (a session that starts in another folder has no `implementer`/`reviewer`/`security-reviewer` types). Loop helpers, one JSON line each: `node tooling/loop/src/review-prep.ts --bead <id> --branch t/<id> [--prev <sha the last reviewer saw>]`, `node tooling/loop/src/loop.ts push-mark` / `await-push <mark> <n>`, `node tooling/loop/src/loop.ts land <id> <sha>`, `node tooling/loop/src/loop.ts docs-check <branch> [sha]` (docs-only branches: the head sha the owner's OK must name). Every `mq enqueue` is pinned with `--sha <reviewed head>` (`requireSha` in `mq.json`): mq lands that exact commit or rejects the entry.

Pipeline: `blueprint` (with the owner) → `cut-list` → `build` (one implementer per bead) → `review` (fresh context) → `merge` (via `mq`). Specs in `docs/specs/`, ADRs in `docs/adr/`, plans in `docs/plans/`, progress in `docs/progress/`.

- Work in a worktree (`wt add <branch>`), never in the `main` worktree. Only `mq` advances `main`; the remote is a push-only backup.
- Test first, then code, then verify green, then `merge`.
- Stop and ask when a spec item is marked **verify** or **open question** (`blueprint` resolves those).

## Hard rules

<Your non-negotiables. The reviewer checks every one. Examples:>
- Every user-data query is scoped to the caller. No exceptions.
- Never print, log or commit secrets.
- Migrations are expand-only unless marked `-- contract`. Never hand-edit applied migrations.

## Definition of done

<What every change ships with. The implementer builds it, the reviewer checks it. Example:>
Tests for each acceptance criterion, verify green, expand-only migration, risk classifier passes or the change is flagged, criteria ticked in `docs/progress/<scope>.md`.
