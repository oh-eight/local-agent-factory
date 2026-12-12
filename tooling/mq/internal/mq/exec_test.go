//go:build unix

package mq

import (
	"context"
	"testing"
	"time"
)

func fastKill(t *testing.T) {
	t.Helper()
	g, w := killGrace, waitDelay
	killGrace, waitDelay = 150*time.Millisecond, 400*time.Millisecond
	t.Cleanup(func() { killGrace, waitDelay = g, w })
}

func TestTimeoutTermsTheWholeGroup(t *testing.T) {
	fastKill(t)
	start := time.Now()
	res, err := runCmd(context.Background(), t.TempDir(), childEnv(), 200*time.Millisecond, nil, "sh", "-c", "sleep 30")
	if err != nil || res.ExitCode != 124 {
		t.Fatalf("exit=%d err=%v", res.ExitCode, err)
	}
	if time.Since(start) > 5*time.Second {
		t.Errorf("took %s", time.Since(start))
	}
}

func TestTimeoutEscalatesToSIGKILLWhenTermIsIgnored(t *testing.T) {
	fastKill(t)
	start := time.Now()
	res, err := runCmd(context.Background(), t.TempDir(), childEnv(), 200*time.Millisecond, nil,
		"sh", "-c", `trap "" TERM; while :; do sleep 1; done`)
	if err != nil || res.ExitCode != 124 {
		t.Fatalf("exit=%d err=%v", res.ExitCode, err)
	}
	if time.Since(start) > 5*time.Second {
		t.Errorf("SIGKILL escalation too slow: %s", time.Since(start))
	}
}

func TestCancelEscalatesToo(t *testing.T) {
	fastKill(t)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := runCmd(ctx, t.TempDir(), childEnv(), 0, nil, "sh", "-c", `trap "" TERM; while :; do sleep 1; done`)
	if err == nil {
		t.Fatal("cancellation must surface as an error")
	}
	if time.Since(start) > 5*time.Second {
		t.Errorf("took %s", time.Since(start))
	}
}

// A background child that inherits the output pipes makes Wait return
// exec.ErrWaitDelay even though the command itself exited. We must report the
// command's real exit code, not an error, and reap the stragglers.
func TestOrphanHoldingPipeKeepsTheRealExitCode(t *testing.T) {
	fastKill(t)
	start := time.Now()
	res, err := runCmd(context.Background(), t.TempDir(), childEnv(), 0, nil, "sh", "-c", "sleep 30 & exit 3")
	if err != nil {
		t.Fatalf("err=%v", err)
	}
	if res.ExitCode != 3 {
		t.Errorf("exit = %d, want 3", res.ExitCode)
	}
	if time.Since(start) > 5*time.Second {
		t.Errorf("took %s", time.Since(start))
	}
	ok, err := runCmd(context.Background(), t.TempDir(), childEnv(), 0, nil, "sh", "-c", "sleep 30 & exit 0")
	if err != nil || ok.ExitCode != 0 {
		t.Errorf("successful command with a lingering child: %+v %v", ok, err)
	}
}
