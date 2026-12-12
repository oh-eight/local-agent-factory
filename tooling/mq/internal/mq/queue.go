package mq

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

func (r *Repo) queuePath() string { return filepath.Join(r.mqDir, "queue") }

func (r *Repo) readQueueLocked() ([]string, error) {
	b, err := os.ReadFile(r.queuePath())
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var q []string
	for _, l := range strings.Split(string(b), "\n") {
		if l = strings.TrimSpace(l); l != "" {
			q = append(q, l)
		}
	}
	return q, nil
}

func (r *Repo) writeQueueLocked(q []string) error {
	body := ""
	if len(q) > 0 {
		body = strings.Join(q, "\n") + "\n"
	}
	return writeFileAtomic(r.queuePath(), []byte(body))
}

func writeFileAtomic(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func (r *Repo) queue() (q []string, err error) {
	if _, statErr := os.Stat(r.mqDir); errors.Is(statErr, fs.ErrNotExist) {
		return nil, nil // nothing ever enqueued; don't create state just to read it
	}
	err = r.withQueueLock(func() error {
		q, err = r.readQueueLocked()
		return err
	})
	return
}

// Enqueue appends branch to the FIFO. Re-enqueueing a branch that is waiting
// is a no-op (it will be built from its tip when its turn comes). If the branch
// is being processed right now, a duplicate entry is appended instead: the run
// in flight may have read the old tip, so new commits need their own pass.
// Enqueueing drops a stale result from a previous attempt.
func (r *Repo) Enqueue(branch string) (EnqueueResult, error) {
	ctx := context.Background()
	if branch == r.cfg.MainBranch {
		return EnqueueResult{}, fmt.Errorf("refusing to enqueue %s itself", branch)
	}
	if err := r.validBranch(ctx, branch); err != nil {
		return EnqueueResult{}, err
	}
	res := EnqueueResult{Branch: branch}
	err := r.withQueueLock(func() error {
		q, err := r.readQueueLocked()
		if err != nil {
			return err
		}
		count, last := 0, 0
		for i, b := range q {
			if b == branch {
				count++
				last = i + 1
			}
		}
		if count > 1 || (count == 1 && !r.inFlight(branch)) {
			res.Position, res.AlreadyQueued = last, true
			return nil
		}
		q = append(q, branch)
		res.Position = len(q)
		if err := r.writeQueueLocked(q); err != nil {
			return err
		}
		if p, err := r.resultPath(branch); err == nil {
			_ = os.Remove(p)
		}
		return nil
	})
	return res, err
}

func (r *Repo) inFlight(branch string) bool {
	info := r.readLockInfo()
	return info.Held && info.Branch == branch
}

// queueHead returns the first branch without removing it: it stays queued
// until its outcome is final, so a crash mid-run loses nothing and a CAS loss
// is "still at the head" with no extra bookkeeping.
func (r *Repo) queueHead() (string, bool, error) {
	q, err := r.queue()
	if err != nil || len(q) == 0 {
		return "", false, err
	}
	return q[0], true, nil
}

func (r *Repo) queueRemove(branch string) error {
	return r.withQueueLock(func() error {
		q, err := r.readQueueLocked()
		if err != nil {
			return err
		}
		for i, b := range q {
			if b == branch {
				q = append(q[:i:i], q[i+1:]...)
				break
			}
		}
		return r.writeQueueLocked(q)
	})
}

func (r *Repo) resultsDir() string { return filepath.Join(r.mqDir, "results") }

// resultFileName encodes a branch name into one flat, injective file name:
// every byte except [A-Za-z0-9_-] becomes %XX (so '/' is %2F and '.' is %2E),
// then ".json" is appended. "foo" -> foo.json, "foo.json/bar" ->
// foo%2Ejson%2Fbar.json: no separators, no leading dot, no collisions. Names
// whose encoding exceeds 180 bytes become <first 150>~<16 hex of sha256>.json
// ('~' never occurs in an encoding otherwise, so the two forms can't collide).
func resultFileName(branch string) string {
	var b strings.Builder
	for _, c := range []byte(branch) {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '-', c == '_':
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	enc := b.String()
	if len(enc) > 180 {
		sum := sha256.Sum256([]byte(branch))
		enc = enc[:150] + "~" + hex.EncodeToString(sum[:8])
	}
	return enc + ".json"
}

// resultPath is results/<resultFileName>, and is checked to sit directly
// inside the results dir.
func (r *Repo) resultPath(branch string) (string, error) {
	dir := filepath.Clean(r.resultsDir())
	p := filepath.Join(dir, resultFileName(branch))
	if filepath.Dir(p) != dir {
		return "", fmt.Errorf("result path for %q escapes %s", branch, dir)
	}
	return p, nil
}

// ResultPath is where the result for branch is (or will be) stored.
func (r *Repo) ResultPath(branch string) string {
	p, _ := r.resultPath(branch)
	return p
}

func (r *Repo) writeResult(res Result) error {
	p, err := r.resultPath(res.Branch)
	if err != nil {
		return err
	}
	b, err := json.MarshalIndent(res, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(p, append(b, '\n'))
}

const statusResultLimit = 20

// Status reports the queue, the lock holder and the most recent results.
func (r *Repo) Status() (*Status, error) {
	q, err := r.queue()
	if err != nil {
		return nil, err
	}
	st := &Status{Queue: q, Lock: r.readLockInfo(), Results: []Result{}}
	if st.Queue == nil {
		st.Queue = []string{}
	}
	entries, _ := os.ReadDir(r.resultsDir())
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(r.resultsDir(), e.Name()))
		if err != nil {
			continue
		}
		var res Result
		if json.Unmarshal(b, &res) == nil {
			st.Results = append(st.Results, res)
		}
	}
	sort.SliceStable(st.Results, func(i, j int) bool { return st.Results[i].FinishedAt > st.Results[j].FinishedAt })
	if len(st.Results) > statusResultLimit {
		st.Results = st.Results[:statusResultLimit]
	}
	return st, nil
}
