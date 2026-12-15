package mq

import "encoding/json"

// Result statuses.
const (
	StatusMerged   = "merged"   // main advanced
	StatusRejected = "rejected" // bounced back to the owner, see Step/ExitCode/Output
	StatusSkipped  = "skipped"  // branch already contained in main, nothing to do
	StatusRequeued = "requeued" // lost the main CAS too often; still at queue head
)

// Result is what mq records per branch in <common-dir>/mq/results/<branch>.json
// and returns from `mq run --json`.
type Result struct {
	Branch     string          `json:"branch"`
	Sha        string          `json:"sha,omitempty"` // pinned sha the entry was enqueued with
	Status     string          `json:"status"`
	Step       string          `json:"step,omitempty"` // failing step on reject: resolve, merge, install, verify, cas
	Command    string          `json:"command,omitempty"`
	ExitCode   int             `json:"exitCode,omitempty"`
	Output     string          `json:"output,omitempty"` // tail of the failing step's combined output
	Base       string          `json:"base,omitempty"`   // main tip the merge was built on
	New        string          `json:"new,omitempty"`    // merge commit (the new main on success)
	RiskLevel  string          `json:"riskLevel,omitempty"`
	Risk       json.RawMessage `json:"risk,omitempty"`
	Warnings   []string        `json:"warnings,omitempty"`
	Attempts   int             `json:"attempts,omitempty"`
	StartedAt  string          `json:"startedAt"`
	FinishedAt string          `json:"finishedAt"`
	Sync       string          `json:"sync,omitempty"` // main worktree sync: ok, skipped, or the error
	PostMerge  *HookResult     `json:"postMerge,omitempty"`
}

// HookResult is the outcome of a resume or post-merge hook.
type HookResult struct {
	Command  string `json:"command"`
	ExitCode int    `json:"exitCode"`
	Output   string `json:"output,omitempty"`
}

// RunReport is the outcome of one `mq run`.
type RunReport struct {
	Resume     *HookResult `json:"resume,omitempty"`
	Results    []Result    `json:"results"`
	CASRetries int         `json:"casRetries"`
}

// EnqueueResult is the outcome of `mq enqueue`.
type EnqueueResult struct {
	Branch        string `json:"branch"`
	Sha           string `json:"sha,omitempty"`
	Position      int    `json:"position"` // 1-based
	AlreadyQueued bool   `json:"alreadyQueued"`
}

// LockInfo describes the run lock.
type LockInfo struct {
	Held   bool   `json:"held"`
	PID    int    `json:"pid,omitempty"`
	Branch string `json:"branch,omitempty"`
	Since  string `json:"since,omitempty"`
}

// Status is the outcome of `mq status`.
type Status struct {
	Queue   []string `json:"queue"` // "<branch>" or "<branch> <pinned sha>"
	Lock    LockInfo `json:"lock"`
	Results []Result `json:"results"` // newest first, capped
}
