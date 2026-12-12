//go:build unix

package mq

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Variables so tests can shrink them.
var (
	// killGrace is how long a SIGTERMed process group gets before SIGKILL.
	killGrace = 3 * time.Second
	// waitDelay bounds how long we wait for output pipes after a process exits
	// or is cancelled (orphaned children can hold them open).
	waitDelay = 5 * time.Second
)

const (
	tailLines = 150
	tailBytes = 32 * 1024
)

// tail keeps the end of s: at most tailLines lines and tailBytes bytes.
func tail(s string) string {
	s = strings.TrimRight(s, "\n")
	if lines := strings.Split(s, "\n"); len(lines) > tailLines {
		s = "[... truncated ...]\n" + strings.Join(lines[len(lines)-tailLines:], "\n")
	}
	if len(s) > tailBytes {
		s = "[... truncated ...]\n" + s[len(s)-tailBytes:]
	}
	return s
}

// childEnv is the environment for child processes: ours, minus git variables
// that would redirect git at the wrong repo (set when mq runs inside a hook),
// plus extra.
func childEnv(extra ...string) []string {
	var env []string
	for _, kv := range os.Environ() {
		switch {
		case strings.HasPrefix(kv, "GIT_DIR="), strings.HasPrefix(kv, "GIT_WORK_TREE="),
			strings.HasPrefix(kv, "GIT_INDEX_FILE="), strings.HasPrefix(kv, "GIT_PREFIX="):
			continue
		}
		env = append(env, kv)
	}
	return append(env, extra...)
}

// execResult is the outcome of a child process.
type execResult struct {
	ExitCode int
	Stdout   string
	Output   string // stdout and stderr interleaved
}

// runCmd runs name+args in dir, killing the whole process group on ctx cancel
// or timeout (0 = none). tee, if non-nil, also receives the combined output.
// A non-zero exit is not an error; err is for failures to run at all and for
// cancellation of ctx.
func runCmd(ctx context.Context, dir string, env []string, timeout time.Duration, tee io.Writer, name string, args ...string) (execResult, error) {
	runCtx := ctx
	if timeout > 0 {
		var cancel context.CancelFunc
		runCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	cmd := exec.CommandContext(runCtx, name, args...)
	cmd.Dir = dir
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// Cancel/timeout: SIGTERM the group, a short grace, then SIGKILL the group.
	var killMu sync.Mutex
	var killTimer *time.Timer
	cmd.Cancel = func() error {
		pgid := cmd.Process.Pid
		killMu.Lock()
		killTimer = time.AfterFunc(killGrace, func() { _ = syscall.Kill(-pgid, syscall.SIGKILL) })
		killMu.Unlock()
		return syscall.Kill(-pgid, syscall.SIGTERM)
	}
	cmd.WaitDelay = waitDelay

	// stdout and stderr are copied by separate goroutines, so every writer
	// they share goes through one mutex.
	var mu sync.Mutex
	var stdout, combined bytes.Buffer
	var sink io.Writer = &lockedWriter{mu: &mu, w: &combined}
	if tee != nil {
		sink = io.MultiWriter(sink, &lockedWriter{mu: &mu, w: tee})
	}
	cmd.Stderr = sink
	cmd.Stdout = io.MultiWriter(&lockedWriter{mu: &mu, w: &stdout}, sink)
	err := cmd.Run()
	killMu.Lock()
	if killTimer != nil { // we cancelled it: don't leave group members behind
		killTimer.Stop()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	killMu.Unlock()

	mu.Lock()
	res := execResult{Stdout: stdout.String(), Output: combined.String()}
	mu.Unlock()
	if err == nil {
		return res, nil
	}
	if ctx.Err() != nil {
		return res, ctx.Err()
	}
	if runCtx.Err() != nil { // our timeout
		res.ExitCode = 124
		res.Output += fmt.Sprintf("\n[mq] killed: exceeded stepTimeoutSeconds (%s)\n", timeout)
		return res, nil
	}
	// The command exited but something it left behind kept the output pipes
	// open past WaitDelay. The exit status is still the command's own; reap
	// the stragglers.
	if errors.Is(err, exec.ErrWaitDelay) && cmd.ProcessState != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		res.ExitCode = cmd.ProcessState.ExitCode()
		if res.ExitCode < 0 {
			res.ExitCode = 128
		}
		return res, nil
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		res.ExitCode = ee.ExitCode()
		if res.ExitCode < 0 { // killed by signal
			res.ExitCode = 128
		}
		return res, nil
	}
	return res, err
}

type lockedWriter struct {
	mu *sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

// shellQuote single-quotes s for sh.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
