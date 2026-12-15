package mq

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fixture is a throwaway git repo (main worktree on `main`, one commit) plus a
// scratch dir holding the fake verify / risk / hook scripts. Feature branches
// live in their own worktrees, like real agent worktrees do.
type fixture struct {
	t       *testing.T
	root    string // main worktree
	scratch string // scripts, logs, feature worktrees
	cfg     map[string]any
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.com",
		"GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s (in %s): %v\n%s", strings.Join(args, " "), dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	base := t.TempDir()
	f := &fixture{t: t, root: filepath.Join(base, "repo"), scratch: filepath.Join(base, "scratch")}
	if err := os.MkdirAll(f.root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(f.scratch, 0o755); err != nil {
		t.Fatal(err)
	}
	git(t, f.root, "init", "-q", "-b", "main")
	git(t, f.root, "config", "user.name", "test")
	git(t, f.root, "config", "user.email", "test@example.com")
	writeFile(t, filepath.Join(f.root, "README.md"), "base\n")
	writeFile(t, filepath.Join(f.root, "shared.txt"), "line one\n")
	git(t, f.root, "add", "-A")
	git(t, f.root, "commit", "-q", "-m", "base")

	// Fake verify: red when a BAD file exists in the throwaway worktree. When
	// scratch/move-main exists it moves `main` underneath mq once (same tree,
	// so the main worktree stays clean) to force a CAS failure.
	writeFile(t, filepath.Join(f.scratch, "verify.sh"), `#!/bin/sh
echo "verifying $MQ_BRANCH base=$MQ_BASE new=$MQ_NEW"
echo "$MQ_BRANCH" >> "`+f.scratch+`/verify.log"
if [ -f "`+f.scratch+`/move-main" ]; then
  rm "`+f.scratch+`/move-main"
  tree=$(git -C "`+f.root+`" rev-parse 'main^{tree}')
  new=$(git -C "`+f.root+`" commit-tree "$tree" -p main -m "concurrent commit")
  git -C "`+f.root+`" update-ref refs/heads/main "$new"
fi
if [ -e BAD ]; then
  echo "BAD file present, failing" >&2
  exit 3
fi
exit 0
`)
	writeFile(t, filepath.Join(f.scratch, "risk.sh"), `#!/bin/sh
echo "$@" >> "`+f.scratch+`/risk.log"
if [ -f "`+f.scratch+`/risk-high" ]; then
  echo '{"level":"high","reasons":[{"rule":"test","file":"x","detail":"forced"}]}'
else
  echo '{"level":"low","reasons":[]}'
fi
`)
	writeFile(t, filepath.Join(f.scratch, "post.sh"), `#!/bin/sh
echo "$MQ_BRANCH $MQ_SHA $MQ_RISK_LEVEL $MQ_RISK_JSON" >> "`+f.scratch+`/post.log"
`)
	f.cfg = map[string]any{
		"installCommand":   "",
		"verifyCommand":    "sh " + filepath.Join(f.scratch, "verify.sh"),
		"riskCommand":      "sh " + filepath.Join(f.scratch, "risk.sh") + " --range {base}..{new} --json",
		"riskScript":       "",
		"pushCommand":      "",
		"postMergeCommand": "sh " + filepath.Join(f.scratch, "post.sh"),
	}
	f.writeConfig()
	return f
}

func (f *fixture) writeConfig() {
	b, err := json.Marshal(f.cfg)
	if err != nil {
		f.t.Fatal(err)
	}
	writeFile(f.t, filepath.Join(f.root, "mq.json"), string(b))
}

// branch creates a feature branch in its own worktree with one commit.
func (f *fixture) branch(name string, files map[string]string) string {
	f.t.Helper()
	wt := filepath.Join(f.scratch, "wt-"+strings.ReplaceAll(name, "/", "-"))
	git(f.t, f.root, "worktree", "add", "-q", "-b", name, wt, "main")
	for p, c := range files {
		writeFile(f.t, filepath.Join(wt, p), c)
	}
	git(f.t, wt, "add", "-A")
	git(f.t, wt, "commit", "-q", "-m", "work on "+name)
	return wt
}

func (f *fixture) open(dir string) *Repo {
	f.t.Helper()
	r, err := Open(dir, &bytes.Buffer{})
	if err != nil {
		f.t.Fatalf("Open(%s): %v", dir, err)
	}
	return r
}

func (f *fixture) run() *RunReport {
	f.t.Helper()
	rep, err := f.open(f.root).Run(context.Background())
	if err != nil {
		f.t.Fatalf("Run: %v", err)
	}
	return rep
}

func (f *fixture) enqueue(dir, branch string) {
	f.t.Helper()
	if _, err := f.open(dir).Enqueue(branch, ""); err != nil {
		f.t.Fatalf("Enqueue(%s): %v", branch, err)
	}
}

func (f *fixture) readLog(name string) string {
	b, err := os.ReadFile(filepath.Join(f.scratch, name))
	if err != nil {
		return ""
	}
	return string(b)
}

func (f *fixture) readResult(branch string) Result {
	f.t.Helper()
	p := filepath.Join(f.root, ".git", "mq", "results", resultFileName(branch))
	b, err := os.ReadFile(p)
	if err != nil {
		f.t.Fatalf("result file for %s: %v", branch, err)
	}
	var res Result
	if err := json.Unmarshal(b, &res); err != nil {
		f.t.Fatalf("result json: %v\n%s", err, b)
	}
	return res
}

func (f *fixture) mainSha() string { return git(f.t, f.root, "rev-parse", "refs/heads/main") }

func TestHappyPath(t *testing.T) {
	f := newFixture(t)
	f.branch("t/one", map[string]string{"one.txt": "1\n"})
	f.branch("t/two", map[string]string{"two.txt": "2\n"})
	f.enqueue(f.root, "t/one")
	f.enqueue(f.root, "t/two")
	before := f.mainSha()

	rep := f.run()

	if len(rep.Results) != 2 {
		t.Fatalf("want 2 results, got %+v", rep.Results)
	}
	for i, want := range []string{"t/one", "t/two"} { // FIFO
		r := rep.Results[i]
		if r.Branch != want || r.Status != StatusMerged {
			t.Fatalf("result %d = %s/%s, want %s/merged", i, r.Branch, r.Status, want)
		}
		if r.RiskLevel != "low" {
			t.Errorf("risk level = %q, want low", r.RiskLevel)
		}
	}
	// main advanced with real --no-ff merge commits containing both branches.
	if parents := strings.Fields(git(t, f.root, "rev-list", "--parents", "-n1", "main")); len(parents) != 3 {
		t.Errorf("tip of main should be a merge commit, parents: %v", parents)
	}
	for _, p := range []string{"one.txt", "two.txt"} {
		if _, err := os.Stat(filepath.Join(f.root, p)); err != nil {
			t.Errorf("main worktree should have been synced, missing %s", p)
		}
	}
	if st := git(t, f.root, "status", "--porcelain", "--untracked-files=no"); st != "" {
		t.Errorf("main worktree dirty after run:\n%s", st)
	}
	if !strings.Contains(git(t, f.root, "rev-list", "main"), before) {
		t.Error("old main not in new main history")
	}
	// Queue drained, throwaway worktrees gone.
	st, err := f.open(f.root).Status()
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Queue) != 0 || st.Lock.Held {
		t.Errorf("queue/lock not clean: %+v", st)
	}
	if wl := git(t, f.root, "worktree", "list", "--porcelain"); strings.Contains(wl, ".mq") {
		t.Errorf("throwaway worktree left behind:\n%s", wl)
	}
	// Classifier saw base..new, post-merge hook saw the new sha.
	if !strings.Contains(f.readLog("risk.log"), before+"..") {
		t.Errorf("risk range missing base: %q", f.readLog("risk.log"))
	}
	if !strings.Contains(f.readLog("post.log"), "t/two "+f.mainSha()+" low") {
		t.Errorf("post-merge hook env wrong: %q", f.readLog("post.log"))
	}
	if res := f.readResult("t/one"); res.Status != StatusMerged || res.New == "" {
		t.Errorf("merged result file: %+v", res)
	}
}

func TestMergeConflictRejects(t *testing.T) {
	f := newFixture(t)
	f.branch("t/a", map[string]string{"shared.txt": "from a\n"})
	f.branch("t/b", map[string]string{"shared.txt": "from b\n"})
	f.enqueue(f.root, "t/a")
	f.enqueue(f.root, "t/b")

	rep := f.run()

	if rep.Results[0].Status != StatusMerged {
		t.Fatalf("t/a should merge: %+v", rep.Results[0])
	}
	b := rep.Results[1]
	if b.Status != StatusRejected || b.Step != "merge" || b.ExitCode == 0 {
		t.Fatalf("t/b should be rejected at merge: %+v", b)
	}
	if !strings.Contains(b.Output, "CONFLICT") {
		t.Errorf("output should carry the conflict: %+v", b)
	}
	if got := f.readResult("t/b"); got.Status != StatusRejected || got.Step != "merge" {
		t.Errorf("result file: %+v", got)
	}
	if strings.Contains(f.readLog("verify.log"), "t/b") {
		t.Error("verify must not run for a conflicting branch")
	}
	if got, _ := os.ReadFile(filepath.Join(f.root, "shared.txt")); string(got) != "from a\n" {
		t.Errorf("main must only contain a's change, got %q", got)
	}
	if q, _ := f.open(f.root).Status(); len(q.Queue) != 0 {
		t.Errorf("rejected branch must leave the queue: %v", q.Queue)
	}
}

func TestRedVerifyRejects(t *testing.T) {
	f := newFixture(t)
	f.branch("t/red", map[string]string{"BAD": "x\n"})
	f.enqueue(f.root, "t/red")
	before := f.mainSha()

	rep := f.run()

	r := rep.Results[0]
	if r.Status != StatusRejected || r.Step != "verify" || r.ExitCode != 3 {
		t.Fatalf("want rejected at verify exit 3, got %+v", r)
	}
	if !strings.Contains(r.Output, "BAD file present") {
		t.Errorf("output tail should include verify stderr: %q", r.Output)
	}
	if f.mainSha() != before {
		t.Error("main must not move on a red branch")
	}
	if strings.Contains(f.readLog("post.log"), "t/red") {
		t.Error("post-merge hook must not run on reject")
	}
	if got := f.readResult("t/red"); got.Step != "verify" || got.ExitCode != 3 {
		t.Errorf("result file: %+v", got)
	}
	if wl := git(t, f.root, "worktree", "list", "--porcelain"); strings.Contains(wl, ".mq") {
		t.Errorf("throwaway worktree left behind after reject:\n%s", wl)
	}
}

func TestCASFailureRequeuesAtHead(t *testing.T) {
	f := newFixture(t)
	f.branch("t/cas", map[string]string{"cas.txt": "1\n"})
	f.branch("t/next", map[string]string{"next.txt": "1\n"})
	f.enqueue(f.root, "t/cas")
	f.enqueue(f.root, "t/next")
	writeFile(t, filepath.Join(f.scratch, "move-main"), "")

	rep := f.run()

	// First attempt on t/cas lost the CAS and was retried (not rejected),
	// ahead of t/next.
	if got := strings.Fields(f.readLog("verify.log")); strings.Join(got, ",") != "t/cas,t/cas,t/next" {
		t.Fatalf("verify order = %v, want t/cas twice then t/next", got)
	}
	if len(rep.Results) != 2 || rep.Results[0].Status != StatusMerged || rep.Results[0].Attempts != 2 {
		t.Fatalf("t/cas should merge on attempt 2: %+v", rep.Results)
	}
	if rep.Results[1].Branch != "t/next" || rep.Results[1].Status != StatusMerged {
		t.Fatalf("t/next should merge: %+v", rep.Results[1])
	}
	if rep.CASRetries != 1 {
		t.Errorf("CASRetries = %d, want 1", rep.CASRetries)
	}
	if !strings.Contains(git(t, f.root, "log", "--format=%s", "main"), "concurrent commit") {
		t.Error("the concurrent commit must survive in main's history")
	}
	for _, p := range []string{"cas.txt", "next.txt"} {
		if _, err := os.Stat(filepath.Join(f.root, p)); err != nil {
			t.Errorf("missing %s on main", p)
		}
	}
}

func TestCASRetriesExhaustedLeavesBranchQueued(t *testing.T) {
	f := newFixture(t)
	f.cfg["maxCasRetries"] = 1
	f.writeConfig()
	// verify moves main every time it sees the marker; recreate it each run.
	writeFile(t, filepath.Join(f.scratch, "verify.sh"), `#!/bin/sh
tree=$(git -C "`+f.root+`" rev-parse 'main^{tree}')
new=$(git -C "`+f.root+`" commit-tree "$tree" -p main -m "concurrent commit")
git -C "`+f.root+`" update-ref refs/heads/main "$new"
`)
	f.branch("t/loser", map[string]string{"l.txt": "1\n"})
	f.enqueue(f.root, "t/loser")

	rep := f.run()

	if len(rep.Results) != 1 || rep.Results[0].Status != StatusRequeued || rep.Results[0].Step != "cas" {
		t.Fatalf("want requeued at cas, got %+v", rep.Results)
	}
	st, _ := f.open(f.root).Status()
	if len(st.Queue) != 1 || st.Queue[0] != "t/loser" {
		t.Errorf("branch must stay at queue head, got %v", st.Queue)
	}
}

func TestQueueSharedAcrossWorktrees(t *testing.T) {
	f := newFixture(t)
	wtA := f.branch("t/wa", map[string]string{"a.txt": "a\n"})
	wtB := f.branch("t/wb", map[string]string{"b.txt": "b\n"})

	// Enqueue each branch from its own worktree; observe from a third place.
	f.enqueue(wtA, "t/wa")
	f.enqueue(wtB, "t/wb")
	st, err := f.open(filepath.Join(wtA)).Status()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(st.Queue, ",") != "t/wa,t/wb" {
		t.Fatalf("queue seen from wtA = %v", st.Queue)
	}
	// Single file in the common dir, none in the linked worktrees' gitdirs.
	if b, err := os.ReadFile(filepath.Join(f.root, ".git", "mq", "queue")); err != nil || strings.TrimSpace(string(b)) != "t/wa\nt/wb" {
		t.Errorf("shared queue file = %q (%v)", b, err)
	}

	// Run from a linked worktree: it must still find main's worktree and land both.
	rep, err := f.open(wtB).Run(context.Background())
	if err != nil {
		t.Fatalf("Run from linked worktree: %v", err)
	}
	if len(rep.Results) != 2 || rep.Results[1].Status != StatusMerged {
		t.Fatalf("results: %+v", rep.Results)
	}
	if st, _ := f.open(wtA).Status(); len(st.Queue) != 0 {
		t.Errorf("queue should be empty, got %v", st.Queue)
	}
}

func TestEnqueueValidation(t *testing.T) {
	f := newFixture(t)
	f.branch("t/ok", map[string]string{"ok.txt": "1\n"})
	r := f.open(f.root)

	if _, err := r.Enqueue("t/does-not-exist", ""); err == nil {
		t.Error("unknown branch must be refused")
	}
	if _, err := r.Enqueue("main", ""); err == nil {
		t.Error("main must be refused")
	}
	first, err := r.Enqueue("t/ok", "")
	if err != nil || first.Position != 1 || first.AlreadyQueued {
		t.Fatalf("first enqueue: %+v %v", first, err)
	}
	again, err := r.Enqueue("t/ok", "")
	if err != nil || !again.AlreadyQueued || again.Position != 1 {
		t.Fatalf("duplicate enqueue should be a no-op: %+v %v", again, err)
	}
	if st, _ := r.Status(); len(st.Queue) != 1 {
		t.Errorf("queue = %v", st.Queue)
	}
}

func TestEnqueueClearsStaleResult(t *testing.T) {
	f := newFixture(t)
	wt := f.branch("t/retry", map[string]string{"BAD": "x\n"})
	f.enqueue(f.root, "t/retry")
	f.run()
	if f.readResult("t/retry").Status != StatusRejected {
		t.Fatal("setup: expected a rejection")
	}
	git(t, wt, "rm", "-q", "BAD")
	git(t, wt, "commit", "-q", "-m", "fix")
	f.enqueue(f.root, "t/retry")
	if _, err := os.Stat(filepath.Join(f.root, ".git", "mq", "results", resultFileName("t/retry"))); !os.IsNotExist(err) {
		t.Error("re-enqueue should drop the stale rejection")
	}
	if rep := f.run(); rep.Results[0].Status != StatusMerged {
		t.Errorf("fixed branch should merge: %+v", rep.Results[0])
	}
}

func TestRefusesDirtyMainWorktree(t *testing.T) {
	f := newFixture(t)
	f.branch("t/d", map[string]string{"d.txt": "1\n"})
	f.enqueue(f.root, "t/d")
	writeFile(t, filepath.Join(f.root, "README.md"), "edited by a human\n")

	_, err := f.open(f.root).Run(context.Background())
	if err == nil || !strings.Contains(err.Error(), "uncommitted") {
		t.Fatalf("want refusal about uncommitted changes, got %v", err)
	}
	if st, _ := f.open(f.root).Status(); len(st.Queue) != 1 {
		t.Errorf("branch must stay queued, got %v", st.Queue)
	}
	// Untracked files are fine.
	git(t, f.root, "checkout", "--", "README.md")
	writeFile(t, filepath.Join(f.root, "scratch.tmp"), "untracked\n")
	if rep := f.run(); rep.Results[0].Status != StatusMerged {
		t.Errorf("untracked files must not block: %+v", rep.Results[0])
	}
}

func TestMainWorktreeOnOtherBranchStillWorks(t *testing.T) {
	f := newFixture(t)
	f.branch("t/o", map[string]string{"o.txt": "1\n"})
	git(t, f.root, "checkout", "-q", "-b", "parking")
	f.enqueue(f.root, "t/o")
	before := git(t, f.root, "rev-parse", "HEAD")

	rep := f.run()

	if rep.Results[0].Status != StatusMerged {
		t.Fatalf("%+v", rep.Results[0])
	}
	if git(t, f.root, "rev-parse", "HEAD") != before {
		t.Error("a worktree on another branch must be left alone")
	}
	if f.mainSha() == before {
		t.Error("main ref should have advanced")
	}
}

func TestMissingRiskScriptIsLowWithWarning(t *testing.T) {
	f := newFixture(t)
	f.cfg["riskScript"] = "tooling/risk/src/cli.ts" // not in the repo
	f.cfg["riskCommand"] = "exit 99"                // must not even run
	f.writeConfig()
	f.branch("t/r", map[string]string{"r.txt": "1\n"})
	f.enqueue(f.root, "t/r")

	rep := f.run()

	r := rep.Results[0]
	if r.Status != StatusMerged || r.RiskLevel != "low" {
		t.Fatalf("missing classifier should be low and merge: %+v", r)
	}
	if len(r.Warnings) == 0 || !strings.Contains(r.Warnings[0], "tooling/risk/src/cli.ts") {
		t.Errorf("expected a warning naming the script: %v", r.Warnings)
	}
}

func TestHighRiskReachesPostMergeHook(t *testing.T) {
	f := newFixture(t)
	writeFile(t, filepath.Join(f.scratch, "risk-high"), "")
	f.branch("t/h", map[string]string{"h.txt": "1\n"})
	f.enqueue(f.root, "t/h")

	r := f.run().Results[0]

	if r.Status != StatusMerged || r.RiskLevel != "high" {
		t.Fatalf("high risk still merges, flagged: %+v", r)
	}
	if !strings.Contains(f.readLog("post.log"), "high {\"level\":\"high\"") {
		t.Errorf("post hook should receive risk json: %q", f.readLog("post.log"))
	}
}

func TestClassifierCrashIsHigh(t *testing.T) {
	f := newFixture(t)
	f.cfg["riskCommand"] = "echo boom >&2; exit 2"
	f.writeConfig()
	f.branch("t/c", map[string]string{"c.txt": "1\n"})
	f.enqueue(f.root, "t/c")

	r := f.run().Results[0]

	if r.Status != StatusMerged || r.RiskLevel != "high" {
		t.Fatalf("a crashing classifier must fail safe to high: %+v", r)
	}
}

func TestResumeHookRunsBeforeProcessing(t *testing.T) {
	f := newFixture(t)
	f.cfg["resumeCommand"] = "echo resumed >> " + filepath.Join(f.scratch, "order.log")
	f.cfg["verifyCommand"] = "echo verify >> " + filepath.Join(f.scratch, "order.log")
	f.writeConfig()
	f.branch("t/res", map[string]string{"r.txt": "1\n"})
	f.enqueue(f.root, "t/res")

	f.run()

	if got := strings.Fields(f.readLog("order.log")); strings.Join(got, ",") != "resumed,verify" {
		t.Errorf("order = %v", got)
	}
}

func TestResumeHookFailureAbortsRun(t *testing.T) {
	f := newFixture(t)
	f.cfg["resumeCommand"] = "echo cannot resume >&2; exit 4"
	f.writeConfig()
	f.branch("t/res2", map[string]string{"r.txt": "1\n"})
	f.enqueue(f.root, "t/res2")
	before := f.mainSha()

	_, err := f.open(f.root).Run(context.Background())

	if err == nil || !strings.Contains(err.Error(), "resume") {
		t.Fatalf("want resume failure, got %v", err)
	}
	if f.mainSha() != before {
		t.Error("nothing may merge while a rollout is unresolved")
	}
}

func TestBackgroundPush(t *testing.T) {
	f := newFixture(t)
	remote := filepath.Join(f.scratch, "origin.git")
	git(t, f.scratch, "init", "-q", "--bare", remote)
	git(t, f.root, "remote", "add", "origin", remote)
	git(t, f.root, "push", "-q", "origin", "main")
	f.cfg["pushCommand"] = "git push origin main"
	f.writeConfig()
	f.branch("t/p", map[string]string{"p.txt": "1\n"})
	f.enqueue(f.root, "t/p")

	f.run()

	want := f.mainSha()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if got := git(t, remote, "rev-parse", "refs/heads/main"); got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("origin/main never reached %s", want)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestStatusReportsResultsAndLockHolder(t *testing.T) {
	f := newFixture(t)
	f.branch("t/s1", map[string]string{"BAD": "x\n"})
	f.enqueue(f.root, "t/s1")
	f.run()

	r := f.open(f.root)
	l, err := r.acquireLock(context.Background(), "t/holder")
	if err != nil {
		t.Fatal(err)
	}
	st, err := r.Status()
	l.release()
	if err != nil {
		t.Fatal(err)
	}
	if !st.Lock.Held || st.Lock.Branch != "t/holder" || st.Lock.PID != os.Getpid() {
		t.Errorf("lock holder not reported: %+v", st.Lock)
	}
	if len(st.Results) != 1 || st.Results[0].Branch != "t/s1" || st.Results[0].Status != StatusRejected {
		t.Errorf("results: %+v", st.Results)
	}
	if st2, _ := r.Status(); st2.Lock.Held {
		t.Errorf("lock should be free after release: %+v", st2.Lock)
	}
}

func TestConfigDefaultsAndOverrides(t *testing.T) {
	d := DefaultConfig()
	if d.MainBranch != "main" || d.VerifyCommand != "pnpm verify" ||
		d.RiskCommand != "node tooling/risk/src/cli.ts --repo {repo} --range {base}..{new} --json" ||
		d.RiskScript != "tooling/risk/src/cli.ts" || d.PushCommand != "git push origin main" ||
		d.PostMergeCommand != "" || d.ResumeCommand != "" || d.StepTimeoutSeconds != 1800 {
		t.Errorf("unexpected defaults: %+v", d)
	}
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "mq.json"), `{"verifyCommand":"make ci","pushCommand":""}`)
	c, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if c.VerifyCommand != "make ci" || c.PushCommand != "" || c.MainBranch != "main" {
		t.Errorf("override merge wrong: %+v", c)
	}
	writeFile(t, filepath.Join(dir, "mq.json"), `{"verifyComand":"typo"}`)
	if _, err := LoadConfig(dir); err == nil {
		t.Error("unknown keys must be an error so typos don't silently use defaults")
	}
	empty := t.TempDir()
	if c, err := LoadConfig(empty); err != nil || c.VerifyCommand != "pnpm verify" {
		t.Errorf("missing mq.json should give defaults: %+v %v", c, err)
	}
}

// trustedClassifier commits a classifier script into main (so it exists at
// base) that reports high iff the range touches danger.txt, and points the
// config at it. It logs its cwd and the --repo it was given.
func (f *fixture) trustedClassifier() {
	f.t.Helper()
	writeFile(f.t, filepath.Join(f.root, "risk", "cli.sh"), `#!/bin/sh
# usage: cli.sh --repo <dir> --range <a..b> --json
repo=$2; range=$4
echo "cwd=$(pwd -P) repo=$repo" >> "`+f.scratch+`/classifier.log"
echo classify >> "`+f.scratch+`/order.log"
if git -C "$repo" diff --name-only "$range" | while read -r f; do [ "$f" = danger.txt ] && echo y; done | head -1 | read -r _; then
  echo '{"level":"high","reasons":[{"rule":"danger","file":"danger.txt","detail":"base classifier"}]}'
else
  echo '{"level":"low","reasons":[]}'
fi
`)
	git(f.t, f.root, "add", "risk")
	git(f.t, f.root, "commit", "-q", "-m", "add trusted classifier")
	f.cfg["riskScript"] = "risk/cli.sh"
	f.cfg["riskCommand"] = "sh risk/cli.sh --repo {repo} --range {base}..{new} --json"
	f.writeConfig()
}

func TestClassifierRunsFromBaseNotFromTheBranch(t *testing.T) {
	f := newFixture(t)
	f.trustedClassifier()
	// The branch rewrites the classifier to always say low, and ships a
	// dangerous change.
	f.branch("t/evil", map[string]string{
		"risk/cli.sh": "#!/bin/sh\necho '{\"level\":\"low\",\"reasons\":[]}'\n",
		"danger.txt":  "boom\n",
	})
	f.enqueue(f.root, "t/evil")

	r := f.run().Results[0]

	if r.Status != StatusMerged || r.RiskLevel != "high" {
		t.Fatalf("base classifier must win over the branch's rewrite: %+v", r)
	}
	log := f.readLog("classifier.log")
	if !strings.Contains(log, "cwd=") || strings.Contains(log, "cwd="+filepath.Join(f.root, ".worktrees", ".mq", "current")) {
		t.Errorf("classifier must not run from the merged tree: %q", log)
	}
	if !strings.Contains(log, "repo=") || !strings.Contains(log, filepath.Join(".worktrees", ".mq", "current")) {
		t.Errorf("classifier must be told the merged tree via --repo: %q", log)
	}
}

func TestClassifierDeletedByBranchStillRunsFromBase(t *testing.T) {
	f := newFixture(t)
	f.trustedClassifier()
	wt := f.branch("t/del", map[string]string{"danger.txt": "boom\n"})
	git(t, wt, "rm", "-q", "risk/cli.sh")
	git(t, wt, "commit", "-q", "-m", "delete the classifier")
	f.enqueue(f.root, "t/del")

	r := f.run().Results[0]

	if r.Status != StatusMerged || r.RiskLevel != "high" {
		t.Fatalf("deleting the classifier must not make a branch low: %+v", r)
	}
	if len(r.Warnings) != 0 {
		t.Errorf("classifier exists at base, no warning expected: %v", r.Warnings)
	}
}

func TestClassifierAddedByBranchDoesNotCountAsPresent(t *testing.T) {
	f := newFixture(t)
	// Base has no classifier; the branch adds one that says high. Bootstrap
	// rule: not at base, so warn and low. The branch's script never runs.
	f.cfg["riskScript"] = "risk/cli.sh"
	f.cfg["riskCommand"] = "sh risk/cli.sh --repo {repo} --range {base}..{new} --json"
	f.writeConfig()
	f.branch("t/boot", map[string]string{"risk/cli.sh": "#!/bin/sh\necho '{\"level\":\"high\",\"reasons\":[]}'\n"})
	f.enqueue(f.root, "t/boot")

	r := f.run().Results[0]

	if r.Status != StatusMerged || r.RiskLevel != "low" || len(r.Warnings) == 0 {
		t.Fatalf("missing at base is warn + low: %+v", r)
	}
}

func TestClassifierRunsBeforeInstallAndVerify(t *testing.T) {
	f := newFixture(t)
	f.trustedClassifier()
	f.cfg["installCommand"] = "echo install >> " + filepath.Join(f.scratch, "order.log")
	f.cfg["verifyCommand"] = "echo verify >> " + filepath.Join(f.scratch, "order.log")
	f.writeConfig()
	f.branch("t/ord", map[string]string{"x.txt": "1\n"})
	f.enqueue(f.root, "t/ord")

	f.run()

	if got := strings.Fields(f.readLog("order.log")); strings.Join(got, ",") != "classify,install,verify" {
		t.Errorf("order = %v, want classify before any branch code runs", got)
	}
}

func TestClassifierBrokenAtBaseIsHigh(t *testing.T) {
	f := newFixture(t)
	f.trustedClassifier()
	writeFile(t, filepath.Join(f.root, "risk", "cli.sh"), "#!/bin/sh\nexit 7\n")
	git(t, f.root, "commit", "-q", "-am", "break classifier")
	f.branch("t/b2", map[string]string{"x.txt": "1\n"})
	f.enqueue(f.root, "t/b2")

	if r := f.run().Results[0]; r.RiskLevel != "high" {
		t.Fatalf("a classifier that exists at base but fails is high: %+v", r)
	}
}

// ---- review round: post-CAS durability, crash recovery, names, pre-flight ----

func quietMainSha(root string) string {
	out, _ := exec.Command("git", "-C", root, "rev-parse", "refs/heads/main").Output()
	return strings.TrimSpace(string(out))
}

func TestPostCASWorkSurvivesCancellation(t *testing.T) {
	f := newFixture(t)
	f.cfg["postMergeCommand"] = "sleep 0.5; echo done >> " + filepath.Join(f.scratch, "post-done.log")
	f.writeConfig()
	f.branch("t/can", map[string]string{"can.txt": "1\n"})
	f.enqueue(f.root, "t/can")
	before := f.mainSha()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { // SIGINT/SIGHUP arrives the instant main moves
		for quietMainSha(f.root) == before {
			time.Sleep(2 * time.Millisecond)
		}
		cancel()
	}()
	_, _ = f.open(f.root).Run(ctx)

	if got := f.readLog("post-done.log"); got != "done\n" {
		t.Errorf("post-merge hook must run to completion after CAS, log=%q", got)
	}
	if res := f.readResult("t/can"); res.Status != StatusMerged || res.PostMerge == nil || res.PostMerge.ExitCode != 0 {
		t.Errorf("result must be recorded: %+v", res)
	}
	if st, _ := f.open(f.root).Status(); len(st.Queue) != 0 {
		t.Errorf("merged branch must leave the queue: %v", st.Queue)
	}
	if _, err := os.Stat(filepath.Join(f.root, "can.txt")); err != nil {
		t.Error("main worktree must be synced")
	}
	if _, err := os.Stat(filepath.Join(f.root, ".git", "mq", "pending-merge.json")); !os.IsNotExist(err) {
		t.Error("pending-merge.json must be gone once the merge is fully recorded")
	}
}

// crashedMerge reproduces a crash between update-ref and everything after it:
// main moved, pending-merge.json written, branch still queued, main worktree
// stale.
func (f *fixture) crashedMerge(branch string) (base, newSha string) {
	f.t.Helper()
	base = f.mainSha()
	tree := git(f.t, f.root, "merge-tree", "--write-tree", "main", branch)
	newSha = git(f.t, f.root, "commit-tree", tree, "-p", base, "-p", branch, "-m", "merge "+branch)
	git(f.t, f.root, "update-ref", "refs/heads/main", newSha, base)
	b, _ := json.Marshal(map[string]any{
		"branch": branch, "base": base, "new": newSha,
		"result": map[string]any{"branch": branch, "status": "merged", "base": base, "new": newSha,
			"riskLevel": "low", "risk": map[string]any{"level": "low", "reasons": []any{}}, "startedAt": now(), "finishedAt": now()},
	})
	writeFile(f.t, filepath.Join(f.root, ".git", "mq", "pending-merge.json"), string(b))
	return base, newSha
}

func TestRecoversMergeInterruptedAfterCAS(t *testing.T) {
	f := newFixture(t)
	f.branch("t/pm", map[string]string{"pm.txt": "1\n"})
	f.enqueue(f.root, "t/pm")
	_, newSha := f.crashedMerge("t/pm")
	if st := git(t, f.root, "status", "--porcelain", "--untracked-files=no"); st == "" {
		t.Fatal("setup: main worktree should look stale/dirty after the simulated crash")
	}

	rep := f.run()

	if len(rep.Results) != 1 || rep.Results[0].Status != StatusMerged || rep.Results[0].New != newSha {
		t.Fatalf("recovered merge should be reported: %+v", rep.Results)
	}
	if st := git(t, f.root, "status", "--porcelain", "--untracked-files=no"); st != "" {
		t.Errorf("main worktree must be synced by recovery:\n%s", st)
	}
	if !strings.Contains(f.readLog("post.log"), "t/pm "+newSha+" low") {
		t.Errorf("post-merge hook must run for the recovered merge: %q", f.readLog("post.log"))
	}
	if res := f.readResult("t/pm"); res.Status != StatusMerged || res.PostMerge == nil {
		t.Errorf("result file: %+v", res)
	}
	if st, _ := f.open(f.root).Status(); len(st.Queue) != 0 {
		t.Errorf("queue: %v", st.Queue)
	}
	if _, err := os.Stat(filepath.Join(f.root, ".git", "mq", "pending-merge.json")); !os.IsNotExist(err) {
		t.Error("pending-merge.json must be deleted after recovery")
	}
	if strings.Count(f.readLog("post.log"), "\n") != 1 {
		t.Errorf("hook must run exactly once: %q", f.readLog("post.log"))
	}
}

func TestStalePendingMergeIsDiscarded(t *testing.T) {
	f := newFixture(t)
	f.branch("t/st", map[string]string{"st.txt": "1\n"})
	f.enqueue(f.root, "t/st")
	// Crash happened before update-ref: `new` never reached main.
	tip := git(t, f.root, "rev-parse", "t/st")
	b, _ := json.Marshal(map[string]any{"branch": "t/st", "base": f.mainSha(), "new": tip})
	writeFile(t, filepath.Join(f.root, ".git", "mq", "pending-merge.json"), string(b))

	rep := f.run()

	if len(rep.Results) != 1 || rep.Results[0].Status != StatusMerged {
		t.Fatalf("branch should simply be processed normally: %+v", rep.Results)
	}
	if strings.Count(f.readLog("post.log"), "\n") != 1 {
		t.Errorf("hook must run once, for the real merge only: %q", f.readLog("post.log"))
	}
	if _, err := os.Stat(filepath.Join(f.root, ".git", "mq", "pending-merge.json")); !os.IsNotExist(err) {
		t.Error("stale pending-merge.json must be removed")
	}
}

func TestInvalidBranchNamesAreRefused(t *testing.T) {
	f := newFixture(t)
	r := f.open(f.root)
	for _, name := range []string{"bad..name", "has space", "-dash", "x.lock", "@{-1}", "a~b", "trailing/", "foo.json/../x", "refs/heads/nope"} {
		if _, err := r.Enqueue(name, ""); err == nil {
			t.Errorf("Enqueue(%q) should be refused", name)
		}
	}
	// A tampered queue file must not get anywhere near a result path either.
	writeFile(t, filepath.Join(f.root, ".git", "mq", "queue"), "../../escape\nbad..name\n")
	rep := f.run()
	if len(rep.Results) != 2 {
		t.Fatalf("results: %+v", rep.Results)
	}
	for _, res := range rep.Results {
		if res.Status != StatusRejected || res.Step != "resolve" {
			t.Errorf("tampered entry must be rejected at resolve: %+v", res)
		}
	}
	if _, err := os.Stat(filepath.Join(f.root, ".git", "escape.json")); !os.IsNotExist(err) {
		t.Error("result written outside the results dir")
	}
	entries, _ := os.ReadDir(filepath.Join(f.root, ".git", "mq", "results"))
	for _, e := range entries {
		if e.IsDir() {
			t.Errorf("results must be flat, found dir %s", e.Name())
		}
	}
}

func TestResultFileNamesCannotCollide(t *testing.T) {
	names := []string{"foo", "foo.json", "foo.json/bar", "foo/bar", "foo%2Fbar", "foo-bar", "foo_bar", "t/0001-b-mq"}
	seen := map[string]string{}
	for _, n := range names {
		enc := resultFileName(n)
		if strings.ContainsAny(enc, "/\\") || strings.HasPrefix(enc, ".") {
			t.Errorf("%q encodes to a path-ish name %q", n, enc)
		}
		if other, dup := seen[enc]; dup {
			t.Errorf("%q and %q collide on %q", n, other, enc)
		}
		seen[enc] = n
	}
	long := strings.Repeat("a", 400)
	if len(resultFileName(long)) > 200 || resultFileName(long) == resultFileName(long+"b") {
		t.Errorf("long names must be shortened but stay distinct")
	}
	// foo and foo.json/bar land side by side in the results dir, both readable.
	f := newFixture(t)
	f.branch("foo", map[string]string{"BAD": "x\n"})
	f.branch("foo.json/bar", map[string]string{"BAD": "x\n"})
	f.enqueue(f.root, "foo")
	f.enqueue(f.root, "foo.json/bar")
	f.run()
	if f.readResult("foo").Branch != "foo" || f.readResult("foo.json/bar").Branch != "foo.json/bar" {
		t.Error("results overwrote each other")
	}
	if st, _ := f.open(f.root).Status(); len(st.Results) != 2 {
		t.Errorf("status should list both results: %+v", st.Results)
	}
}

func TestUntrackedFileBlocksCASAndLeavesBranchQueued(t *testing.T) {
	f := newFixture(t)
	f.branch("t/clash", map[string]string{"one.txt": "from branch\n"})
	f.enqueue(f.root, "t/clash")
	writeFile(t, filepath.Join(f.root, "one.txt"), "precious untracked\n")
	before := f.mainSha()

	_, err := f.open(f.root).Run(context.Background())

	if err == nil || !strings.Contains(err.Error(), "one.txt") {
		t.Fatalf("want an infra error naming the clashing path, got %v", err)
	}
	if f.mainSha() != before {
		t.Error("main must not move")
	}
	if st, _ := f.open(f.root).Status(); len(st.Queue) != 1 {
		t.Errorf("branch must stay queued: %v", st.Queue)
	}
	if b, _ := os.ReadFile(filepath.Join(f.root, "one.txt")); string(b) != "precious untracked\n" {
		t.Error("the untracked file must be untouched")
	}
	if err := os.Remove(filepath.Join(f.root, "one.txt")); err != nil {
		t.Fatal(err)
	}
	if rep := f.run(); rep.Results[0].Status != StatusMerged {
		t.Errorf("after clearing the clash the branch lands: %+v", rep.Results[0])
	}
}

func TestPostCASSyncFailureIsLoud(t *testing.T) {
	f := newFixture(t)
	// Someone edits README.md in the main worktree while verify runs, and the
	// branch changes README.md too, so the checkout update cannot proceed.
	f.cfg["verifyCommand"] = "echo human edit >> " + filepath.Join(f.root, "README.md")
	f.writeConfig()
	f.branch("t/sf", map[string]string{"README.md": "branch version\n"})
	f.enqueue(f.root, "t/sf")
	before := f.mainSha()

	rep, err := f.open(f.root).Run(context.Background())

	if err == nil || !strings.Contains(err.Error(), "sync") {
		t.Fatalf("a failed main worktree sync must fail the run loudly, got %v", err)
	}
	if f.mainSha() == before {
		t.Fatal("main did advance (CAS happened); the error is about the checkout")
	}
	if len(rep.Results) != 1 || !strings.HasPrefix(rep.Results[0].Sync, "failed") {
		t.Errorf("result should carry the sync failure: %+v", rep.Results)
	}
	if !strings.Contains(f.readLog("post.log"), "t/sf") {
		t.Error("the merge itself is real, so the post-merge hook still runs")
	}
}

func TestBranchPlaceholderIsGone(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "mq.json"), `{"verifyCommand":"make ci BRANCH={branch}"}`)
	if _, err := LoadConfig(dir); err == nil || !strings.Contains(err.Error(), "MQ_BRANCH") {
		t.Errorf("{branch} must be rejected with a pointer to $MQ_BRANCH, got %v", err)
	}
}

func TestRepoPlaceholderMustStayUnderWorkDir(t *testing.T) {
	f := newFixture(t)
	r := f.open(f.root)
	ok := filepath.Join(r.workDir(), "current")
	if got, err := r.expandRepo("x --repo {repo} {base}", "B", "N", ok); err != nil || !strings.Contains(got, ok) || !strings.Contains(got, "B") {
		t.Errorf("valid repo: %q %v", got, err)
	}
	for _, bad := range []string{"/etc", "relative/path", r.workDir(), filepath.Join(r.workDir(), "..", "x")} {
		if _, err := r.expandRepo("x {repo}", "B", "N", bad); err == nil {
			t.Errorf("{repo}=%q must be refused", bad)
		}
	}
}

func TestEnqueueWhileInFlightAppendsDuplicate(t *testing.T) {
	f := newFixture(t)
	// First verify blocks until the test says go.
	writeFile(t, filepath.Join(f.scratch, "verify.sh"), `#!/bin/sh
if [ ! -f "`+f.scratch+`/started" ]; then
  touch "`+f.scratch+`/started"
  while [ ! -f "`+f.scratch+`/proceed" ]; do sleep 0.02; done
fi
exit 0
`)
	wt := f.branch("t/fl", map[string]string{"first.txt": "1\n"})
	f.enqueue(f.root, "t/fl")

	done := make(chan *RunReport, 1)
	go func() {
		rep, _ := f.open(f.root).Run(context.Background())
		done <- rep
	}()
	for i := 0; ; i++ {
		if _, err := os.Stat(filepath.Join(f.scratch, "started")); err == nil {
			break
		}
		if i > 500 {
			t.Fatal("verify never started")
		}
		time.Sleep(10 * time.Millisecond)
	}
	// New commit lands on the branch while it is being verified, and the agent
	// enqueues again.
	writeFile(t, filepath.Join(wt, "second.txt"), "2\n")
	git(t, wt, "add", "-A")
	git(t, wt, "commit", "-q", "-m", "more work")
	res, err := f.open(wt).Enqueue("t/fl", "")
	if err != nil || res.AlreadyQueued || res.Position != 2 {
		t.Fatalf("in-flight enqueue must append a duplicate: %+v %v", res, err)
	}
	writeFile(t, filepath.Join(f.scratch, "proceed"), "")

	rep := <-done

	if len(rep.Results) != 2 || rep.Results[0].Status != StatusMerged || rep.Results[1].Status != StatusMerged {
		t.Fatalf("both entries should merge: %+v", rep.Results)
	}
	for _, p := range []string{"first.txt", "second.txt"} {
		if _, err := os.Stat(filepath.Join(f.root, p)); err != nil {
			t.Errorf("%s missing: the new commit was lost", p)
		}
	}
	if st, _ := f.open(f.root).Status(); len(st.Queue) != 0 {
		t.Errorf("queue: %v", st.Queue)
	}
}

func TestDuplicateOfMergedBranchKeepsTheMergedResult(t *testing.T) {
	f := newFixture(t)
	f.branch("t/dm", map[string]string{"dm.txt": "1\n"})
	f.enqueue(f.root, "t/dm")
	f.run()
	// Hand-append a duplicate (what an in-flight enqueue leaves behind).
	writeFile(t, filepath.Join(f.root, ".git", "mq", "queue"), "t/dm\n")

	rep := f.run()

	if len(rep.Results) != 1 || rep.Results[0].Status != StatusSkipped {
		t.Fatalf("%+v", rep.Results)
	}
	if got := f.readResult("t/dm"); got.Status != StatusMerged {
		t.Errorf("a skipped duplicate must not overwrite the merged result: %+v", got)
	}
}

func TestPostMergeHooksAreSerialisedAcrossProcesses(t *testing.T) {
	f := newFixture(t)
	log := filepath.Join(f.scratch, "hooks.log")
	f.cfg["postMergeCommand"] = `echo "start $MQ_BRANCH" >> ` + log + `; sleep 0.4; echo "end $MQ_BRANCH" >> ` + log
	f.writeConfig()
	for _, b := range []string{"t/h1", "t/h2", "t/h3"} {
		f.branch(b, map[string]string{strings.ReplaceAll(b, "/", "_") + ".txt": "1\n"})
		f.enqueue(f.root, b)
	}

	done := make(chan struct{})
	for i := 0; i < 2; i++ { // two `mq run` processes sharing one queue
		go func() {
			_, _ = f.open(f.root).Run(context.Background())
			done <- struct{}{}
		}()
	}
	<-done
	<-done

	lines := strings.Split(strings.TrimSpace(f.readLog("hooks.log")), "\n")
	if len(lines) != 6 {
		t.Fatalf("want 3 hooks, got %v", lines)
	}
	for i, l := range lines {
		want := "start"
		if i%2 == 1 {
			want = "end"
		}
		if !strings.HasPrefix(l, want+" ") {
			t.Fatalf("hooks overlapped (line %d = %q): %v", i, l, lines)
		}
	}
}

func TestPushWrapperLogsExitAndRotates(t *testing.T) {
	f := newFixture(t)
	f.cfg["pushCommand"] = "echo pushing; exit 3"
	f.writeConfig()
	logPath := filepath.Join(f.root, ".git", "mq", "push.log")
	writeFile(t, logPath, strings.Repeat("x", 300*1024))
	f.branch("t/pl", map[string]string{"pl.txt": "1\n"})
	f.enqueue(f.root, "t/pl")

	f.run()

	deadline := time.Now().Add(10 * time.Second)
	for {
		b, _ := os.ReadFile(logPath)
		if strings.Contains(string(b), "[exit 3]") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("push.log never got an exit line: %q", b)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := os.Stat(logPath + ".1"); err != nil {
		t.Error("oversized push.log should have been rotated to push.log.1")
	}
}

func TestRemoveWorktreeRefusesPathsOutsideWorkDir(t *testing.T) {
	f := newFixture(t)
	r := f.open(f.root)
	outside := filepath.Join(f.scratch, "precious")
	writeFile(t, filepath.Join(outside, "file"), "keep me")
	r.removeWorktree(context.Background(), outside)
	r.removeWorktree(context.Background(), r.workDir())
	r.removeWorktree(context.Background(), "")
	if _, err := os.Stat(filepath.Join(outside, "file")); err != nil {
		t.Error("removeWorktree deleted something outside workDir")
	}
}

func TestPinnedEntryLandsThatSha(t *testing.T) {
	f := newFixture(t)
	wt := f.branch("t/pin", map[string]string{"pin.txt": "1\n"})
	sha := git(t, wt, "rev-parse", "HEAD")
	res, err := f.open(f.root).Enqueue("t/pin", sha)
	if err != nil || res.Sha != sha {
		t.Fatalf("Enqueue pinned: %+v %v", res, err)
	}
	if st, _ := f.open(f.root).Status(); len(st.Queue) != 1 || st.Queue[0] != "t/pin "+sha {
		t.Fatalf("queue line: %v", st.Queue)
	}
	rep := f.run()
	if len(rep.Results) != 1 || rep.Results[0].Status != StatusMerged || rep.Results[0].Sha != sha {
		t.Fatalf("pinned entry should merge: %+v", rep.Results)
	}
	if p2 := git(t, f.root, "rev-parse", rep.Results[0].New+"^2"); p2 != sha {
		t.Errorf("merged %s, want the pinned %s", p2, sha)
	}
	if st, _ := f.open(f.root).Status(); len(st.Queue) != 0 {
		t.Errorf("queue not drained: %v", st.Queue)
	}
}

func TestPinnedEntryRejectsWhenBranchMoved(t *testing.T) {
	f := newFixture(t)
	wt := f.branch("t/moved", map[string]string{"a.txt": "1\n"})
	sha := git(t, wt, "rev-parse", "HEAD")
	if _, err := f.open(f.root).Enqueue("t/moved", sha); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(wt, "late.txt"), "unreviewed\n")
	git(t, wt, "add", "-A")
	git(t, wt, "commit", "-q", "-m", "late commit")
	before := f.mainSha()

	rep := f.run()

	if len(rep.Results) != 1 || rep.Results[0].Status != StatusRejected || rep.Results[0].Step != "resolve" {
		t.Fatalf("moved pinned entry must be rejected at resolve: %+v", rep.Results)
	}
	if !strings.Contains(rep.Results[0].Output, "moved since it was enqueued") {
		t.Errorf("output: %q", rep.Results[0].Output)
	}
	if f.mainSha() != before {
		t.Error("main must not move")
	}
	if f.readLog("verify.log") != "" || f.readLog("risk.log") != "" {
		t.Error("nothing of the moved branch may run")
	}
	if st, _ := f.open(f.root).Status(); len(st.Queue) != 0 {
		t.Errorf("rejected entry must leave the queue: %v", st.Queue)
	}
}

func TestEnqueuePinValidation(t *testing.T) {
	f := newFixture(t)
	wt := f.branch("t/v", map[string]string{"v.txt": "1\n"})
	sha := git(t, wt, "rev-parse", "HEAD")
	r := f.open(f.root)
	for _, bad := range []string{sha[:12], strings.ToUpper(sha), sha + "0", "HEAD"} {
		if _, err := r.Enqueue("t/v", bad); err == nil {
			t.Errorf("sha %q must be refused", bad)
		}
	}
	if _, err := r.Enqueue("t/v", f.mainSha()); err == nil || !strings.Contains(err.Error(), "not the pinned") {
		t.Errorf("a sha the branch is not at must be refused: %v", err)
	}
	f.cfg["requireSha"] = true
	f.writeConfig()
	if _, err := f.open(f.root).Enqueue("t/v", ""); err == nil || !strings.Contains(err.Error(), "requireSha") {
		t.Errorf("requireSha must refuse an unpinned enqueue: %v", err)
	}
	if res, err := f.open(f.root).Enqueue("t/v", sha); err != nil || res.Position != 1 {
		t.Fatalf("pinned enqueue under requireSha: %+v %v", res, err)
	}
	if res, _ := f.open(f.root).Enqueue("t/v", sha); !res.AlreadyQueued {
		t.Error("the same pinned entry is already queued")
	}
}

func TestRecoveryRemovesPinnedEntry(t *testing.T) {
	f := newFixture(t)
	wt := f.branch("t/rp", map[string]string{"rp.txt": "1\n"})
	sha := git(t, wt, "rev-parse", "HEAD")
	if _, err := f.open(f.root).Enqueue("t/rp", sha); err != nil {
		t.Fatal(err)
	}
	_, newSha := f.crashedMergePinned("t/rp", sha)
	rep := f.run()
	if len(rep.Results) != 1 || rep.Results[0].Status != StatusMerged || rep.Results[0].New != newSha {
		t.Fatalf("recovered: %+v", rep.Results)
	}
	if st, _ := f.open(f.root).Status(); len(st.Queue) != 0 {
		t.Errorf("pinned entry must leave the queue after recovery: %v", st.Queue)
	}
}

// crashedMergePinned is crashedMerge for a pinned entry, as writePending records it.
func (f *fixture) crashedMergePinned(branch, sha string) (base, newSha string) {
	f.t.Helper()
	base = f.mainSha()
	tree := git(f.t, f.root, "merge-tree", "--write-tree", "main", sha)
	newSha = git(f.t, f.root, "commit-tree", tree, "-p", base, "-p", sha, "-m", "merge "+branch)
	git(f.t, f.root, "update-ref", "refs/heads/main", newSha, base)
	b, _ := json.Marshal(map[string]any{
		"branch": branch, "entry": branch + " " + sha, "base": base, "new": newSha,
		"result": map[string]any{"branch": branch, "sha": sha, "status": "merged", "base": base, "new": newSha,
			"riskLevel": "low", "risk": map[string]any{"level": "low", "reasons": []any{}}, "startedAt": now(), "finishedAt": now()},
	})
	writeFile(f.t, filepath.Join(f.root, ".git", "mq", "pending-merge.json"), string(b))
	return base, newSha
}

func TestUnpinnedOrMalformedLineRejectedUnderRequireSha(t *testing.T) {
	f := newFixture(t)
	f.branch("t/legacy", map[string]string{"l.txt": "1\n"})
	f.branch("t/bad-pin", map[string]string{"b.txt": "1\n"})
	f.cfg["requireSha"] = true
	f.writeConfig()
	// Lines an older mq (or a hand edit) could have left behind.
	writeFile(t, filepath.Join(f.root, ".git", "mq", "queue"), "t/legacy\nt/bad-pin ABC\n")
	before := f.mainSha()

	rep := f.run()

	if len(rep.Results) != 2 {
		t.Fatalf("want 2 results, got %+v", rep.Results)
	}
	for _, r := range rep.Results {
		if r.Status != StatusRejected || r.Step != "resolve" {
			t.Errorf("%s must be rejected at resolve: %+v", r.Branch, r)
		}
	}
	if f.mainSha() != before || f.readLog("verify.log") != "" || f.readLog("risk.log") != "" {
		t.Error("nothing of an unpinned or malformed entry may run or land")
	}
}

func TestResolveRejectKeepsAnEarlierMergedResult(t *testing.T) {
	f := newFixture(t)
	wt := f.branch("t/x", map[string]string{"x.txt": "1\n"})
	sha := git(t, wt, "rev-parse", "HEAD")
	f.cfg["requireSha"] = true
	f.writeConfig()
	// A pinned entry, then a leftover unpinned line for the same branch.
	writeFile(t, filepath.Join(f.root, ".git", "mq", "queue"), "t/x "+sha+"\nt/x\n")

	rep := f.run()

	if len(rep.Results) != 2 || rep.Results[0].Status != StatusMerged || rep.Results[1].Status != StatusRejected {
		t.Fatalf("want merged then rejected: %+v", rep.Results)
	}
	if res := f.readResult("t/x"); res.Status != StatusMerged || res.Sha != sha {
		t.Errorf("stored result must stay the merge: %+v", res)
	}
}
