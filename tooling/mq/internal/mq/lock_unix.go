//go:build unix

package mq

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// lockHandle is an exclusive flock on <mq>/lock. The kernel drops it if mq
// dies, so a crash never wedges the queue. The holder's identity is written
// into the lock file for `mq status`.
type lockHandle struct {
	f *os.File
}

func tryFlock(f *os.File) (bool, error) {
	err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
		return false, nil
	}
	return false, err
}

func unflock(f *os.File) { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN) }

// flockPoll blocks (polling, so ctx can cancel) until the named lock file in
// the mq dir is ours. onWait is called once if we have to wait.
func (r *Repo) flockPoll(ctx context.Context, name string, onWait func()) (*os.File, error) {
	if err := os.MkdirAll(r.mqDir, 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(r.mqDir, name), os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		return nil, err
	}
	warned := false
	for {
		ok, err := tryFlock(f)
		if err != nil {
			f.Close()
			return nil, err
		}
		if ok {
			return f, nil
		}
		if !warned && onWait != nil {
			onWait()
			warned = true
		}
		select {
		case <-ctx.Done():
			f.Close()
			return nil, ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
}

// acquireLock takes the run lock (merges are frozen for everyone else).
func (r *Repo) acquireLock(ctx context.Context, branch string) (*lockHandle, error) {
	f, err := r.flockPoll(ctx, "lock", func() {
		info := r.readLockInfo()
		r.logf("waiting for the merge lock (held by pid %d, %s)", info.PID, info.Branch)
	})
	if err != nil {
		return nil, err
	}
	h := &lockHandle{f: f}
	if err := h.write(LockInfo{Held: true, PID: os.Getpid(), Branch: branch, Since: now()}); err != nil {
		h.release()
		return nil, err
	}
	return h, nil
}

// acquireHookLock takes hook.lock, which serialises post-merge hooks (releases)
// across `mq run` processes. It is taken before the run lock is released and
// held through the hook, so releases happen in merge order.
func (r *Repo) acquireHookLock(ctx context.Context) (*lockHandle, error) {
	f, err := r.flockPoll(ctx, "hook.lock", func() { r.logf("waiting for another post-merge hook to finish") })
	if err != nil {
		return nil, err
	}
	return &lockHandle{f: f}, nil
}

func (h *lockHandle) write(info LockInfo) error {
	b, _ := json.Marshal(info)
	if err := h.f.Truncate(0); err != nil {
		return err
	}
	_, err := h.f.WriteAt(b, 0)
	return err
}

func (h *lockHandle) setBranch(branch string) error {
	return h.write(LockInfo{Held: true, PID: os.Getpid(), Branch: branch, Since: now()})
}

func (h *lockHandle) release() {
	if h == nil || h.f == nil {
		return
	}
	_ = h.f.Truncate(0)
	unflock(h.f)
	h.f.Close()
	h.f = nil
}

// readLockInfo reports whether the run lock is held, and by whom.
func (r *Repo) readLockInfo() LockInfo {
	path := filepath.Join(r.mqDir, "lock")
	f, err := os.OpenFile(path, os.O_RDWR, 0o644)
	if err != nil {
		return LockInfo{}
	}
	defer f.Close()
	ok, err := tryFlock(f)
	if err == nil && ok {
		unflock(f)
		return LockInfo{}
	}
	info := LockInfo{Held: true}
	if b, err := os.ReadFile(path); err == nil && len(b) > 0 {
		var parsed LockInfo
		if json.Unmarshal(b, &parsed) == nil {
			info = parsed
			info.Held = true
		}
	}
	return info
}

// withQueueLock serialises edits to the queue file. It's separate from the run
// lock so `mq enqueue` works while a long `mq run` holds the merge lock.
func (r *Repo) withQueueLock(fn func() error) error {
	if err := os.MkdirAll(r.mqDir, 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(r.mqDir, "queue.lock"), os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("queue lock: %w", err)
	}
	defer unflock(f)
	return fn()
}
