---
name: blueprint
description: Interview the owner to resolve every "verify" and "open question" item for a milestone before any building starts, then record ADRs and update the spec. Use before each milestone or when the owner says "blueprint <scope> <milestone>".
disable-model-invocation: true
argument-hint: <scope> <milestone>
---

# blueprint

Run with the owner, interactively. The swarm never guesses past this point.

## 1. Collect

1. Read `CLAUDE.md`, the shared docs it points to (under `docs/specs/`), and the spec for `<scope>`.
2. List the milestone's items:
   `rg -n -i 'verify|open question|assumption|not chosen|TBD' docs/specs/`
   Keep the ones that gate this milestone. Add any decision the milestone needs that no spec covers.
3. Skip items an ADR in `docs/adr/` already settles (`fd . docs/adr`).

## 2. Interview

One question at a time. For each item:

1. State the item and why it blocks the milestone, in two lines.
2. For **verify** items, check the vendor's current docs first (WebFetch or search). Quote only what matters and give the URL and date.
3. Give a recommended answer with the trade-off, then ask. Offer one real alternative, not a menu.
4. The owner decides. If they say "your call", record your recommendation and mark it so.

Keep questions terse. Never batch them.

## 3. Compliance checklist (once per milestone)

Ask only what the milestone touches, from the compliance list in `CLAUDE.md` (for example: DPA with every processor that sees customer data, new or changed subprocessors, payment-provider acceptable-use policy, data region). Skip if the project has none.

## 4. Write

- One ADR per decision: `docs/adr/NNNN-<slug>.md` (next free number). Sections: Status, Context, Decision, Consequences, Source (URL and date for verified facts).
- Update the spec in place: replace each **verify** or **open question** marker with the answer and `(ADR NNNN)`. Do not delete unresolved ones; leave them and list them below.
- If `<scope>` has its own `CLAUDE.md`, add the ADR to its ADR list.
- Work in a docs worktree (`wt add docs/<slug>`), never the main worktree. Commit: `docs(<scope>): blueprint <milestone>`. Docs-only branches can be enqueued with `merge` after the owner's OK; show the owner the branch's head sha (`node tooling/loop/src/loop.ts docs-check <branch>`), since the OK covers that sha only and mq lands exactly that sha.

## 5. Finish

Report: ADRs written, spec items closed, items still open (with who owns each). If anything gating is still open, say the milestone is **not ready** and do not hand off to `cut-list`.

## Rules

- Never invent numbers. Label assumptions as assumptions.
- Never resolve a human-bound item (security sign-off, DNS, vendor accounts, real-client testing, deploys) by asking an agent; mark it for the owner.
