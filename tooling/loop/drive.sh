#!/bin/sh
# Start the orchestrator from the main worktree root, so Claude Code loads
# .claude/agents (implementer, reviewer, security-reviewer) and .claude/settings.json.
# Started from anywhere else (a parent folder, a chat project thread), every subagent
# falls back to general-purpose with every MCP tool schema attached on every call,
# on the wrong model.
set -eu
root="$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)"
root="$(dirname "$root")"
cd "$root"
node tooling/loop/src/loop.ts preflight
exec claude --agent orchestrator "$@"
