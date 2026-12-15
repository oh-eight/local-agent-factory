package mq

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// Config is the optional `mq.json` at the root of the main worktree. Absent
// keys keep their defaults; a key set to "" disables that step where noted.
type Config struct {
	// MainBranch is the branch mq advances.
	MainBranch string `json:"mainBranch"`
	// WorkDir holds the throwaway worktree. Relative paths resolve against the
	// main worktree. Default: <main worktree>/.worktrees/.mq
	WorkDir string `json:"workDir"`
	// InstallCommand runs in the throwaway worktree before verify (a fresh
	// worktree has no node_modules). "" skips it.
	InstallCommand string `json:"installCommand"`
	// VerifyCommand must exit 0 for the branch to land.
	VerifyCommand string `json:"verifyCommand"`
	// RiskCommand prints the classifier JSON on stdout. It runs from a worktree
	// checked out at base, never from the merged tree. {repo} (the merged tree),
	// {base} and {new} are substituted. The branch name is only ever passed as
	// $MQ_BRANCH, never spliced into a command line.
	RiskCommand string `json:"riskCommand"`
	// RiskScript is looked up at base (git cat-file -e base:<path>). Absent at
	// base means "classifier not landed yet": warn and treat as low. "" skips
	// the check.
	RiskScript string `json:"riskScript"`
	// PushCommand runs detached in the main worktree after a merge. "" disables.
	PushCommand string `json:"pushCommand"`
	// PostMergeCommand runs after the lock is released, with MQ_SHA etc. in env.
	PostMergeCommand string `json:"postMergeCommand"`
	// ResumeCommand runs once at the start of every `mq run` (interrupted rollouts).
	ResumeCommand string `json:"resumeCommand"`
	// RequireSha refuses `mq enqueue` without --sha, so every entry lands
	// exactly the commit that was reviewed.
	RequireSha bool `json:"requireSha"`
	// MaxCASRetries is how many times a branch may lose the main CAS and be
	// retried before the run stops and leaves it queued.
	MaxCASRetries int `json:"maxCasRetries"`
	// StepTimeoutSeconds kills install/verify/risk and resume/post-merge hook
	// commands that run longer (SIGTERM, short grace, SIGKILL on the process
	// group). 0 means no timeout. Default 1800 (assumption: a verify that takes
	// longer than 30 minutes is hung).
	StepTimeoutSeconds int `json:"stepTimeoutSeconds"`
}

// DefaultConfig returns the built-in defaults.
func DefaultConfig() Config {
	return Config{
		MainBranch:       "main",
		InstallCommand:   "pnpm install --frozen-lockfile",
		VerifyCommand:    "pnpm verify",
		RiskCommand:      "node tooling/risk/src/cli.ts --repo {repo} --range {base}..{new} --json",
		RiskScript:       "tooling/risk/src/cli.ts",
		PushCommand:      "git push origin main",
		PostMergeCommand: "",
		ResumeCommand:    "",
		MaxCASRetries:    5,

		StepTimeoutSeconds: 1800,
	}
}

// LoadConfig reads <root>/mq.json over the defaults. A missing file is fine;
// unknown keys are an error so a typo can't silently fall back to a default.
func LoadConfig(root string) (Config, error) {
	cfg := DefaultConfig()
	path := filepath.Join(root, "mq.json")
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return cfg, nil
	}
	if err != nil {
		return cfg, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return DefaultConfig(), fmt.Errorf("%s: %w", path, err)
	}
	if cfg.MainBranch == "" {
		return DefaultConfig(), fmt.Errorf("%s: mainBranch must not be empty", path)
	}
	if cfg.VerifyCommand == "" {
		return DefaultConfig(), fmt.Errorf("%s: verifyCommand must not be empty", path)
	}
	for key, cmd := range map[string]string{
		"installCommand": cfg.InstallCommand, "verifyCommand": cfg.VerifyCommand, "riskCommand": cfg.RiskCommand,
		"pushCommand": cfg.PushCommand, "postMergeCommand": cfg.PostMergeCommand, "resumeCommand": cfg.ResumeCommand,
	} {
		if strings.Contains(cmd, "{branch}") {
			return DefaultConfig(), fmt.Errorf("%s: %s uses {branch}, which no longer exists (a branch name spliced into a shell command is an injection risk); use $MQ_BRANCH", path, key)
		}
	}
	if cfg.StepTimeoutSeconds < 0 {
		cfg.StepTimeoutSeconds = 0
	}
	if cfg.MaxCASRetries < 0 {
		cfg.MaxCASRetries = 0
	}
	return cfg, nil
}
