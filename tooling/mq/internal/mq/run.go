//go:build unix

package mq

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func (r *Repo) timeout() time.Duration {
	return time.Duration(r.cfg.StepTimeoutSeconds) * time.Second
}

// expand substitutes {base} and {new} (both shas) in a command. The branch
// name is deliberately not a placeholder: it reaches commands only as
// $MQ_BRANCH, never spliced into shell text.
func expand(cmd, base, new string) string {
	return strings.NewReplacer("{base}", base, "{new}", new).Replace(cmd)
}

// underWorkDir reports whether p is strictly inside the throwaway work dir.
func (r *Repo) underWorkDir(p string) bool {
	if p == "" {
		return false
	}
	wd, p := filepath.Clean(r.workDir()), filepath.Clean(p)
	return filepath.IsAbs(p) && p != wd && strings.HasPrefix(p, wd+string(os.PathSeparator))
}

// expandRepo is expand plus {repo}: the merged tree, which must be an absolute
// path under workDir (it is shell-quoted when substituted).
func (r *Repo) expandRepo(cmd, base, new, repo string) (string, error) {
	if !r.underWorkDir(repo) {
		return "", fmt.Errorf("refusing {repo}=%q: not an absolute path under %s", repo, r.workDir())
	}
	return expand(strings.ReplaceAll(cmd, "{repo}", shellQuote(repo)), base, new), nil
}

// env is the environment for steps and hooks. MQ_* describe the branch in flight.
func (r *Repo) env(branch, base, new string, extra ...string) []string {
	kv := []string{
		"MQ_BRANCH=" + branch, "MQ_BASE=" + base, "MQ_NEW=" + new,
		"MQ_MAIN_ROOT=" + r.root, "MQ_COMMON_DIR=" + r.commonDir,
	}
	return childEnv(append(kv, extra...)...)
}

func (r *Repo) shell(ctx context.Context, dir, cmdline string, env []string) (execResult, error) {
	return runCmd(ctx, dir, env, r.timeout(), r.stream, "sh", "-c", cmdline)
}

// Run processes the queue until it is empty: resume hook first, then one
// branch at a time, each under the merge lock. Rejections are results, not
// errors; an error means the run could not continue (dirty main worktree,
// failed resume hook, cancellation) and leaves the queue as it was.
func (r *Repo) Run(ctx context.Context) (*RunReport, error) {
	rep := &RunReport{Results: []Result{}}
	if err := r.mkMqDir(); err != nil {
		return rep, err
	}

	if r.cfg.ResumeCommand != "" {
		lock, err := r.acquireLock(ctx, "(resume)")
		if err != nil {
			return rep, err
		}
		r.logf("resume: %s", r.cfg.ResumeCommand)
		out, err := r.shell(ctx, r.root, r.cfg.ResumeCommand, r.env("", "", ""))
		lock.release()
		if err != nil {
			return rep, err
		}
		rep.Resume = &HookResult{Command: r.cfg.ResumeCommand, ExitCode: out.ExitCode, Output: tail(out.Output)}
		if out.ExitCode != 0 {
			return rep, fmt.Errorf("resume hook failed (exit %d), not merging anything until it succeeds:\n%s", out.ExitCode, tail(out.Output))
		}
	}

	if err := r.recoverPending(ctx, rep); err != nil {
		return rep, err
	}

	attempts, casLosses := map[string]int{}, map[string]int{}
	for {
		if err := ctx.Err(); err != nil {
			return rep, err
		}
		stop, err := r.runNext(ctx, rep, attempts, casLosses)
		if err != nil {
			return rep, err
		}
		if stop {
			return rep, nil
		}
	}
}

// runNext handles the head of the queue. stop is true when the queue is empty
// or the run should halt.
func (r *Repo) runNext(ctx context.Context, rep *RunReport, attempts, casLosses map[string]int) (stop bool, err error) {
	lock, err := r.acquireLock(ctx, "")
	if err != nil {
		return true, err
	}
	defer lock.release()

	entry, ok, err := r.queueHead()
	if err != nil || !ok {
		return true, err
	}
	branch, pin := parseEntry(entry)
	_ = lock.setBranch(branch)
	if err := r.ensureMainWorktreeClean(ctx); err != nil {
		return true, err
	}

	attempts[entry]++
	r.logf("%s: attempt %d", branch, attempts[entry])
	res, casLost, err := r.processBranch(ctx, branch, pin)
	if err != nil {
		return true, err
	}
	res.Attempts = attempts[entry]

	if casLost {
		// main moved under us. The branch is still at the queue head; just go
		// round again on the new tip, unless it keeps losing.
		casLosses[entry]++
		rep.CASRetries++
		if casLosses[entry] > r.cfg.MaxCASRetries {
			res.Status, res.Step = StatusRequeued, "cas"
			res.Output = fmt.Sprintf("main moved %d times during verification; branch left at the head of the queue. Something other than mq is advancing %s.", casLosses[entry], r.cfg.MainBranch)
			rep.Results = append(rep.Results, res)
			_ = r.writeResult(res)
			r.logf("%s: %s", branch, res.Output)
			return true, nil
		}
		r.logf("%s: %s moved during verification, re-queued at head", branch, r.cfg.MainBranch)
		return false, nil
	}

	// From here on main has (if merged) already moved: finish recording and
	// releasing even if we were just told to stop. context.WithoutCancel keeps
	// SIGINT/SIGTERM/SIGHUP from leaving a merge half-recorded.
	bg := context.WithoutCancel(ctx)
	if res.Status == StatusSkipped || (res.Status == StatusRejected && res.Step == "resolve") {
		// A duplicate (or a stale unpinned or moved) entry for an
		// already-merged branch must not replace the merged result agents are
		// reading; the run report still carries this outcome.
		if prev, ok := r.readResult(branch); !ok || prev.Status != StatusMerged {
			if err := r.writeResult(res); err != nil {
				return true, err
			}
		}
	} else if err := r.writeResult(res); err != nil {
		return true, err
	}
	if err := r.queueRemove(entry); err != nil {
		return true, err
	}

	if res.Status != StatusMerged {
		lock.release()
		r.logf("%s: %s", branch, summary(res))
		rep.Results = append(rep.Results, res)
		return false, nil
	}

	// Serialise hooks across processes: take hook.lock before the run lock goes,
	// hold it through the hook, so releases happen in merge order.
	hook, err := r.acquireHookLock(bg)
	if err != nil {
		return true, err
	}
	defer hook.release()
	lock.release() // merges are unfrozen before push and release work
	r.logf("%s: %s", branch, summary(res))

	r.afterMerge(bg, &res)
	_ = r.writeResult(res)
	r.deletePending()
	rep.Results = append(rep.Results, res)
	return false, r.syncError(res)
}

// syncError makes a failed main worktree sync loud. The merge itself is real
// (main moved, the hook ran), but the checkout is now stale and the next run
// would refuse anyway, so stop with a non-zero exit.
func (r *Repo) syncError(res Result) error {
	if !strings.HasPrefix(res.Sync, "failed") {
		return nil
	}
	return fmt.Errorf("%s was merged (%s is now %s) but the main worktree sync failed (it is now stale): %s\nfix it by hand (git -C %s status), then rerun",
		res.Branch, r.cfg.MainBranch, short(res.New), res.Sync, r.root)
}

// readResult loads a stored result, if any.
func (r *Repo) readResult(branch string) (Result, bool) {
	p, err := r.resultPath(branch)
	if err != nil {
		return Result{}, false
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return Result{}, false
	}
	var res Result
	return res, json.Unmarshal(b, &res) == nil
}

func summary(res Result) string {
	switch res.Status {
	case StatusRejected:
		return fmt.Sprintf("rejected at %s (exit %d)", res.Step, res.ExitCode)
	case StatusMerged:
		return fmt.Sprintf("merged as %s, risk %s", short(res.New), res.RiskLevel)
	default:
		return res.Status
	}
}

func short(sha string) string {
	if len(sha) > 8 {
		return sha[:8]
	}
	return sha
}

// processBranch builds, verifies and (if green) lands one branch. The lock is
// held by the caller. A non-nil error is infrastructure failure or
// cancellation and does not reject the branch.
func (r *Repo) processBranch(ctx context.Context, branch, pin string) (res Result, casLost bool, err error) {
	res = Result{Branch: branch, Sha: pin, StartedAt: now()}
	finish := func() (Result, bool, error) { res.FinishedAt = now(); return res, false, nil }
	reject := func(step, cmd string, code int, out string) (Result, bool, error) {
		res.Status, res.Step, res.Command, res.ExitCode, res.Output = StatusRejected, step, cmd, code, tail(out)
		return finish()
	}
	mainRef := "refs/heads/" + r.cfg.MainBranch

	if err := r.validBranch(ctx, branch); err != nil {
		if ctx.Err() != nil {
			return res, false, ctx.Err()
		}
		return reject("resolve", "", 1, err.Error())
	}
	// Re-check at run time: a queue line may predate requireSha or pinning, or
	// may have been written by hand. Nothing of such an entry runs.
	if pin == "" && r.cfg.RequireSha {
		return reject("resolve", "", 1, fmt.Sprintf("%s is queued without a pinned sha and mq.json sets requireSha: enqueue it again with --sha <reviewed head>", branch))
	}
	if pin != "" && !isFullSha(pin) {
		return reject("resolve", "", 1, fmt.Sprintf("%s is queued with a malformed pin %q", branch, pin))
	}
	branchSha, err := r.refSha(ctx, "refs/heads/"+branch)
	if err != nil {
		if ctx.Err() != nil {
			return res, false, ctx.Err()
		}
		return reject("resolve", "", 1, fmt.Sprintf("branch %q no longer exists", branch))
	}
	if pin != "" && branchSha != pin {
		// Moved since it was reviewed and enqueued: land nothing, run nothing of it.
		return reject("resolve", "", 1, fmt.Sprintf("%s moved since it was enqueued: pinned %s, now %s; review the new head and enqueue it again", branch, pin, branchSha))
	}
	base, err := r.refSha(ctx, mainRef)
	if err != nil {
		return res, false, fmt.Errorf("resolving %s: %w", mainRef, err)
	}
	res.Base = base

	anc, err := r.gitRaw(ctx, r.root, nil, "merge-base", "--is-ancestor", branchSha, base)
	if err != nil {
		return res, false, err
	}
	if anc.ExitCode == 0 {
		res.Status = StatusSkipped
		res.Output = fmt.Sprintf("%s is already contained in %s", branch, r.cfg.MainBranch)
		return finish()
	}

	// Throwaway worktree at the main tip. The lock guarantees nobody else uses
	// workDir, so anything already there is a leftover from a crash.
	path := filepath.Join(r.workDir(), "current")
	r.removeWorktree(ctx, path)
	r.removeWorktree(ctx, filepath.Join(r.workDir(), "base"))
	if err := os.MkdirAll(r.workDir(), 0o755); err != nil {
		return res, false, err
	}
	if _, err := r.git(ctx, r.root, "worktree", "add", "--detach", path, base); err != nil {
		return res, false, err
	}
	defer r.removeWorktree(context.Background(), path)

	mergeCmd := fmt.Sprintf("git merge --no-ff %s", branch)
	mg, err := r.gitRaw(ctx, path, nil, "-c", "commit.gpgsign=false", "merge", "--no-ff", "--no-verify",
		"-m", fmt.Sprintf("Merge branch '%s' via mq", branch), branchSha)
	if err != nil {
		return res, false, err
	}
	if mg.ExitCode != 0 {
		return reject("merge", mergeCmd, mg.ExitCode, mg.Output)
	}
	newSha, err := r.git(ctx, path, "rev-parse", "HEAD")
	if err != nil {
		return res, false, err
	}
	res.New = newSha
	env := r.env(branch, base, newSha)

	// Classify before any branch-controlled code (install, verify) runs, and
	// from the trusted base, never from the merged tree.
	if err := r.classify(ctx, path, branch, base, newSha, &res); err != nil {
		return res, false, err
	}

	for _, step := range []struct{ name, cmd string }{
		{"install", r.cfg.InstallCommand},
		{"verify", r.cfg.VerifyCommand},
	} {
		if step.cmd == "" {
			continue
		}
		cmd := expand(step.cmd, base, newSha)
		r.logf("%s: %s: %s", branch, step.name, cmd)
		out, err := r.shell(ctx, path, cmd, env)
		if err != nil {
			if ctx.Err() != nil {
				return res, false, ctx.Err()
			}
			return reject(step.name, cmd, -1, err.Error())
		}
		if out.ExitCode != 0 {
			return reject(step.name, cmd, out.ExitCode, out.Output)
		}
	}

	// Last look before main moves: the checkout update after the CAS must not
	// trample untracked files in the main worktree.
	if err := r.preflightUntracked(ctx, base, newSha); err != nil {
		return res, false, err
	}

	// Record the intent before the ref moves, so a crash between update-ref and
	// the bookkeeping after it can be completed by the next run.
	if err := r.writePending(res); err != nil {
		return res, false, err
	}

	// Compare-and-swap: only advance main if it is still where we built on.
	cas, err := r.gitRaw(ctx, r.root, nil, "update-ref", "-m", "mq: merge "+branch, mainRef, newSha, base)
	if err != nil {
		r.deletePending()
		return res, false, err
	}
	if cas.ExitCode != 0 {
		r.deletePending()
		r.logf("%s: update-ref %s lost the CAS: %s", branch, mainRef, strings.TrimSpace(cas.Output))
		res.FinishedAt = now()
		return res, true, nil
	}
	// main has moved. Nothing after this point may be abandoned on cancellation.
	res.Sync = r.syncMainWorktree(context.WithoutCancel(ctx), base, newSha)
	if strings.HasPrefix(res.Sync, "failed") {
		res.Warnings = append(res.Warnings, "main worktree sync "+res.Sync)
	}
	res.Status = StatusMerged
	return finish()
}

// removeWorktree deletes the throwaway worktree. Idempotent.
func (r *Repo) removeWorktree(ctx context.Context, path string) {
	if !r.underWorkDir(path) { // never RemoveAll anything we didn't create
		r.logf("refusing to remove %q: not under %s", path, r.workDir())
		return
	}
	_, _ = r.gitRaw(ctx, r.root, nil, "worktree", "remove", "--force", path)
	_ = os.RemoveAll(path)
	_, _ = r.gitRaw(ctx, r.root, nil, "worktree", "prune")
}

// classify runs the risk classifier on base..new and records the result. The
// classifier must not be controllable by the branch it classifies, so it runs
// from a worktree checked out at base (trusted, never touched by the branch),
// and is told to read the merged tree via {repo}. It is looked up at base with
// `git cat-file -e`, so a branch that deletes or rewrites it changes nothing.
// Not present at base is the bootstrap case: warn, treat as low. Present but
// failing is high (fail safe), never a rejection.
func (r *Repo) classify(ctx context.Context, repo, branch, base, newSha string, res *Result) error {
	setRisk := func(level string, raw json.RawMessage) {
		res.RiskLevel, res.Risk = level, raw
	}
	skipped := func(why string) {
		res.Warnings = append(res.Warnings, why+"; treating as low risk")
		r.logf("%s: warning: %s; treating as low risk", branch, why)
		raw, _ := json.Marshal(map[string]any{"level": "low", "reasons": []any{}, "skipped": why})
		setRisk("low", raw)
	}
	broken := func(why string) {
		res.Warnings = append(res.Warnings, why+"; treating as high risk")
		r.logf("%s: warning: %s; treating as high risk", branch, why)
		raw, _ := json.Marshal(map[string]any{"level": "high", "reasons": []map[string]string{
			{"rule": "classifier-error", "file": "", "detail": why},
		}})
		setRisk("high", raw)
	}

	if r.cfg.RiskCommand == "" {
		skipped("no riskCommand configured")
		return nil
	}
	if s := r.cfg.RiskScript; s != "" {
		ex, err := r.gitRaw(ctx, r.root, nil, "cat-file", "-e", base+":"+s)
		if err != nil {
			return err
		}
		if ex.ExitCode != 0 {
			skipped("risk classifier not found at " + s + " in " + short(base))
			return nil
		}
	}

	trusted := filepath.Join(r.workDir(), "base")
	r.removeWorktree(ctx, trusted)
	if _, err := r.git(ctx, r.root, "worktree", "add", "--detach", trusted, base); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		broken("could not check out the classifier at base: " + err.Error())
		return nil
	}
	defer r.removeWorktree(context.Background(), trusted)

	cmd, err := r.expandRepo(r.cfg.RiskCommand, base, newSha, repo)
	if err != nil {
		return err
	}
	r.logf("%s: risk (from base): %s", branch, cmd)
	out, err := r.shell(ctx, trusted, cmd, r.env(branch, base, newSha, "MQ_REPO="+repo))
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		broken("risk classifier could not run: " + err.Error())
		return nil
	}
	if out.ExitCode != 0 {
		broken(fmt.Sprintf("risk classifier exited %d: %s", out.ExitCode, tail(out.Output)))
		return nil
	}
	var parsed struct {
		Level string `json:"level"`
	}
	stdout := strings.TrimSpace(out.Stdout)
	if err := json.Unmarshal([]byte(stdout), &parsed); err != nil || (parsed.Level != "low" && parsed.Level != "high") {
		broken("risk classifier printed no valid {level} JSON: " + tail(stdout))
		return nil
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, []byte(stdout)); err != nil {
		broken("risk classifier printed invalid JSON")
		return nil
	}
	setRisk(parsed.Level, compact.Bytes())
	return nil
}

// afterMerge runs after the lock is released: background push, then the
// post-merge hook (synchronously, so releases happen in merge order). A
// failing hook is recorded, not a rejection: main has already advanced.
func (r *Repo) afterMerge(ctx context.Context, res *Result) {
	if r.cfg.PushCommand != "" {
		r.spawnDetached(expand(r.cfg.PushCommand, res.Base, res.New))
	}
	if r.cfg.PostMergeCommand == "" {
		return
	}
	cmd := expand(r.cfg.PostMergeCommand, res.Base, res.New)
	r.logf("%s: post-merge: %s", res.Branch, cmd)
	env := r.env(res.Branch, res.Base, res.New, "MQ_SHA="+res.New, "MQ_RISK_LEVEL="+res.RiskLevel, "MQ_RISK_JSON="+string(res.Risk))
	out, err := r.shell(ctx, r.root, cmd, env)
	hr := &HookResult{Command: cmd, ExitCode: out.ExitCode, Output: tail(out.Output)}
	if err != nil {
		hr.ExitCode, hr.Output = -1, err.Error()
	}
	if hr.ExitCode != 0 {
		res.Warnings = append(res.Warnings, fmt.Sprintf("post-merge hook exited %d", hr.ExitCode))
	}
	res.PostMerge = hr
}

// pushLogMax is when push.log is rotated to push.log.1 (one generation kept).
const pushLogMax = 256 * 1024

// spawnDetached starts cmdline in its own session so it outlives mq, logging
// to <mq>/push.log with a trailing [exit N] line.
func (r *Repo) spawnDetached(cmdline string) {
	logPath := filepath.Join(r.mqDir, "push.log")
	if fi, err := os.Stat(logPath); err == nil && fi.Size() > pushLogMax {
		_ = os.Rename(logPath, logPath+".1")
	}
	logf, err := os.OpenFile(logPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		r.logf("push: %v", err)
		return
	}
	fmt.Fprintf(logf, "\n[%s] %s\n", now(), cmdline)
	// The command comes through the environment so it is never re-quoted.
	cmd := exec.Command("sh", "-c", `sh -c "$MQ_PUSH_CMD"; echo "[exit $?]"`)
	cmd.Dir, cmd.Env = r.root, childEnv("MQ_PUSH_CMD="+cmdline)
	cmd.Stdout, cmd.Stderr = logf, logf
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		r.logf("push: %v", err)
		logf.Close()
		return
	}
	go func() { _ = cmd.Wait(); logf.Close() }()
}

// ---- crash recovery ----

// pendingMerge is <mq>/pending-merge.json: written just before update-ref,
// deleted once the merge is fully recorded and its hook has run. If it is
// still there at the start of a run, mq died in between.
type pendingMerge struct {
	Branch string  `json:"branch"`
	Entry  string  `json:"entry,omitempty"` // queue line; absent in records from before pinning
	Base   string  `json:"base"`
	New    string  `json:"new"`
	Result *Result `json:"result,omitempty"` // everything known so far (risk, warnings...)
}

func (r *Repo) pendingPath() string { return filepath.Join(r.mqDir, "pending-merge.json") }

func (r *Repo) writePending(res Result) error {
	res.Status = StatusMerged
	b, err := json.MarshalIndent(pendingMerge{Branch: res.Branch, Entry: entryLine(res.Branch, res.Sha), Base: res.Base, New: res.New, Result: &res}, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(r.pendingPath(), append(b, '\n'))
}

func (r *Repo) deletePending() { _ = os.Remove(r.pendingPath()) }

// recoverPending finishes a merge that was interrupted after update-ref. It
// runs under the run lock and hook lock, so it can never race a live process
// that is mid-merge or mid-hook. If `new` never reached main the crash was
// before update-ref: the record is stale and the branch is simply still queued.
func (r *Repo) recoverPending(ctx context.Context, rep *RunReport) error {
	b, err := os.ReadFile(r.pendingPath())
	if os.IsNotExist(err) {
		return nil
	}
	lock, err := r.acquireLock(ctx, "(recover)")
	if err != nil {
		return err
	}
	defer lock.release()
	bg := context.WithoutCancel(ctx)
	hook, err := r.acquireHookLock(bg)
	if err != nil {
		return err
	}
	defer hook.release()

	// Re-read now that we hold both locks: a live run may have finished it.
	b, err = os.ReadFile(r.pendingPath())
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var pm pendingMerge
	if err := json.Unmarshal(b, &pm); err != nil || pm.New == "" || pm.Branch == "" {
		return fmt.Errorf("%s is unreadable; inspect it, compare with `git log %s`, and delete it by hand", r.pendingPath(), r.cfg.MainBranch)
	}
	tip, err := r.refSha(ctx, "refs/heads/"+r.cfg.MainBranch)
	if err != nil {
		return err
	}
	anc, err := r.gitRaw(ctx, r.root, nil, "merge-base", "--is-ancestor", pm.New, tip)
	if err != nil {
		return err
	}
	if anc.ExitCode != 0 {
		r.logf("discarding stale pending merge of %s (%s never reached %s)", pm.Branch, short(pm.New), r.cfg.MainBranch)
		r.deletePending()
		return nil
	}

	r.logf("%s: finishing merge %s interrupted after the %s ref moved", pm.Branch, short(pm.New), r.cfg.MainBranch)
	res := Result{Branch: pm.Branch, Base: pm.Base, New: pm.New, StartedAt: now()}
	if pm.Result != nil {
		res = *pm.Result
	}
	res.Status = StatusMerged
	if res.RiskLevel == "" { // never classified as far as we know: fail safe
		res.RiskLevel = "high"
		res.Risk = json.RawMessage(`{"level":"high","reasons":[{"rule":"classifier-error","file":"","detail":"risk result lost in an interrupted run"}]}`)
	}
	res.Warnings = append(res.Warnings, "completed by a later run after the previous one was interrupted")
	if tip == pm.New {
		res.Sync = r.syncMainWorktree(bg, pm.Base, pm.New)
	} else {
		res.Sync = "skipped"
	}
	res.FinishedAt = now()
	if err := r.writeResult(res); err != nil {
		return err
	}
	entry := pm.Entry
	if entry == "" {
		entry = pm.Branch
	}
	if err := r.queueRemove(entry); err != nil {
		return err
	}
	lock.release()

	r.afterMerge(bg, &res)
	_ = r.writeResult(res)
	r.deletePending()
	rep.Results = append(rep.Results, res)
	return r.syncError(res)
}
