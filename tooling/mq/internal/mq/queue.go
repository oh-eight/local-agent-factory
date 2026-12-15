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

// A queue line is "<branch>" or "<branch> <sha>": a pinned entry lands that
// exact commit or nothing. Git branch names cannot contain a space.
func parseEntry(line string) (branch, sha string) {
	branch, sha, _ = strings.Cut(line, " ")
	return branch, sha
}

func entryLine(branch, sha string) string {
	if sha == "" {
		return branch
	}
	return branch + " " + sha
}

func isFullSha(s string) bool {
	if len(s) != 40 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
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

// Enqueue appends branch to the FIFO. With a sha (full 40 hex, the reviewed
// head) the entry is pinned: the branch must point at it now, and at merge
// time mq refuses the entry if the branch has moved and merges that exact
// commit otherwise. Unpinned entries (refused when requireSha is set) are
// built from the tip when their turn comes. Re-enqueueing the same entry that
// is waiting is a no-op. If it is being processed right now, a duplicate entry
// is appended instead: the run in flight may have read the old tip, so new
// commits need their own pass. Enqueueing drops a stale result from a previous
// attempt.
func (r *Repo) Enqueue(branch, sha string) (EnqueueResult, error) {
	ctx := context.Background()
	if branch == r.cfg.MainBranch {
		return EnqueueResult{}, fmt.Errorf("refusing to enqueue %s itself", branch)
	}
	if err := r.validBranch(ctx, branch); err != nil {
		return EnqueueResult{}, err
	}
	if sha == "" && r.cfg.RequireSha {
		return EnqueueResult{}, fmt.Errorf("mq.json sets requireSha: enqueue %s --sha <reviewed head sha>", branch)
	}
	if sha != "" {
		if !isFullSha(sha) {
			return EnqueueResult{}, fmt.Errorf("--sha must be a full 40-hex commit sha, got %q", sha)
		}
		tip, err := r.refSha(ctx, "refs/heads/"+branch)
		if err != nil {
			return EnqueueResult{}, err
		}
		if tip != sha {
			return EnqueueResult{}, fmt.Errorf("%s is at %s, not the pinned %s: review the new head first", branch, tip, sha)
		}
	}
	line := entryLine(branch, sha)
	res := EnqueueResult{Branch: branch, Sha: sha}
	err := r.withQueueLock(func() error {
		q, err := r.readQueueLocked()
		if err != nil {
			return err
		}
		count, last := 0, 0
		for i, l := range q {
			if l == line {
				count++
				last = i + 1
			}
		}
		if count > 1 || (count == 1 && !r.inFlight(line)) {
			res.Position, res.AlreadyQueued = last, true
			return nil
		}
		q = append(q, line)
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

// inFlight reports whether the run lock is processing this queue entry. The
// lock records the branch name, so a pinned entry counts as in flight when its
// branch is.
func (r *Repo) inFlight(line string) bool {
	info := r.readLockInfo()
	b, _ := parseEntry(line)
	return info.Held && info.Branch == b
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

// queueRemove drops the first line equal to entry.
func (r *Repo) queueRemove(entry string) error {
	return r.withQueueLock(func() error {
		q, err := r.readQueueLocked()
		if err != nil {
			return err
		}
		for i, l := range q {
			if l == entry {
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
