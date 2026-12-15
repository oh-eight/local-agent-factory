package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func sh(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null",
		"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@e.com", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@e.com")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// TestCLIJSON drives the real command surface (enqueue, status, run, status)
// with --json against a temp repo, from a linked worktree.
func TestCLIJSON(t *testing.T) {
	base := t.TempDir()
	repo := filepath.Join(base, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	sh(t, repo, "git", "init", "-q", "-b", "main")
	sh(t, repo, "git", "config", "user.name", "t")
	sh(t, repo, "git", "config", "user.email", "t@e.com")
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	sh(t, repo, "git", "add", "-A")
	sh(t, repo, "git", "commit", "-q", "-m", "init")
	cfg := `{"installCommand":"","verifyCommand":"test -f feature.txt","riskScript":"","riskCommand":"echo '{\"level\":\"low\",\"reasons\":[]}'","pushCommand":""}`
	if err := os.WriteFile(filepath.Join(repo, "mq.json"), []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	wt := filepath.Join(base, "wt")
	sh(t, repo, "git", "worktree", "add", "-q", "-b", "t/feat", wt, "main")
	if err := os.WriteFile(filepath.Join(wt, "feature.txt"), []byte("f\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	sh(t, wt, "git", "add", "-A")
	sh(t, wt, "git", "commit", "-q", "-m", "feat")

	call := func(dir string, args ...string) (int, []byte) {
		t.Helper()
		old, _ := os.Getwd()
		if err := os.Chdir(dir); err != nil {
			t.Fatal(err)
		}
		defer os.Chdir(old)
		var out, errb bytes.Buffer
		code := run(args, &out, &errb)
		return code, out.Bytes()
	}

	// enqueue with no argument uses the current branch of the worktree.
	code, out := call(wt, "enqueue", "--json")
	var enq struct {
		Branch   string `json:"branch"`
		Position int    `json:"position"`
	}
	if err := json.Unmarshal(out, &enq); err != nil || code != 0 || enq.Branch != "t/feat" || enq.Position != 1 {
		t.Fatalf("enqueue: code=%d %s", code, out)
	}

	code, out = call(repo, "status", "--json")
	var st struct {
		Queue []string `json:"queue"`
		Lock  struct {
			Held bool `json:"held"`
		} `json:"lock"`
	}
	if err := json.Unmarshal(out, &st); err != nil || code != 0 || len(st.Queue) != 1 || st.Lock.Held {
		t.Fatalf("status: code=%d %s", code, out)
	}

	code, out = call(repo, "run", "--json")
	var rep struct {
		Results []struct {
			Branch    string `json:"branch"`
			Status    string `json:"status"`
			RiskLevel string `json:"riskLevel"`
		} `json:"results"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(out, &rep); err != nil || code != 0 || rep.Error != "" ||
		len(rep.Results) != 1 || rep.Results[0].Status != "merged" || rep.Results[0].RiskLevel != "low" {
		t.Fatalf("run: code=%d %s", code, out)
	}
	if _, err := os.Stat(filepath.Join(repo, "feature.txt")); err != nil {
		t.Error("main worktree should contain the merged file")
	}

	// Now a branch that fails verify: exit code 1, still valid JSON.
	sh(t, repo, "git", "worktree", "add", "-q", "-b", "t/bad", filepath.Join(base, "wt2"), "main~1")
	sh(t, filepath.Join(base, "wt2"), "git", "commit", "-q", "--allow-empty", "-m", "nothing useful")
	if code, _ := call(repo, "enqueue", "t/bad", "--json"); code != 0 {
		t.Fatal("enqueue t/bad")
	}
	// t/bad lacks feature.txt on its own, but merging onto main brings it in,
	// so break verify instead.
	if err := os.WriteFile(filepath.Join(repo, "mq.json"), []byte(strings.Replace(cfg, "test -f feature.txt", "false", 1)), 0o644); err != nil {
		t.Fatal(err)
	}
	code, out = call(repo, "run", "--json")
	if err := json.Unmarshal(out, &rep); err != nil || code != 1 || len(rep.Results) != 1 || rep.Results[0].Status != "rejected" {
		t.Fatalf("rejected run: code=%d %s", code, out)
	}

	// --sha pins the entry; it must be the branch's current head.
	sh(t, repo, "git", "worktree", "add", "-q", "-b", "t/pin", filepath.Join(base, "wt3"), "main")
	sh(t, filepath.Join(base, "wt3"), "git", "commit", "-q", "--allow-empty", "-m", "pinned")
	head := strings.TrimSpace(sh(t, filepath.Join(base, "wt3"), "git", "rev-parse", "HEAD"))
	if code, out := call(repo, "enqueue", "t/pin", "--sha", "0123456789012345678901234567890123456789", "--json"); code != 2 || !strings.Contains(string(out), "not the pinned") {
		t.Errorf("enqueue at a sha the branch is not at: code=%d %s", code, out)
	}
	code, out = call(repo, "enqueue", "t/pin", "--sha="+head, "--json")
	var pinned struct {
		Sha string `json:"sha"`
	}
	if err := json.Unmarshal(out, &pinned); err != nil || code != 0 || pinned.Sha != head {
		t.Fatalf("pinned enqueue: code=%d %s", code, out)
	}
	if code, _ := call(repo, "enqueue", "t/pin", "--sha"); code != 2 {
		t.Error("--sha without a value must exit 2")
	}
	if code, _ := call(repo, "status", "--sha", head); code != 2 {
		t.Error("--sha on status must exit 2")
	}

	if code, _ := call(repo, "bogus"); code != 2 {
		t.Errorf("unknown command exit = %d, want 2", code)
	}
}
