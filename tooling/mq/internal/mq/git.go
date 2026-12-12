package mq

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// gitTimeout bounds every plain git call (a variable so tests can shrink it).
var gitTimeout = 120 * time.Second

func now() string { return time.Now().UTC().Format(time.RFC3339) }

// gitErr is a failed git invocation.
type gitErr struct {
	args   []string
	code   int
	output string
}

func (e *gitErr) Error() string {
	return fmt.Sprintf("git %s: exit %d: %s", strings.Join(e.args, " "), e.code, strings.TrimSpace(e.output))
}

// git runs git in dir and returns trimmed stdout.
func (r *Repo) git(ctx context.Context, dir string, args ...string) (string, error) {
	res, err := runCmd(ctx, dir, r.gitEnv, gitTimeout, nil, "git", args...)
	if err != nil {
		return "", err
	}
	if res.ExitCode != 0 {
		return "", &gitErr{args: args, code: res.ExitCode, output: res.Output}
	}
	return strings.TrimSpace(res.Stdout), nil
}

// gitRaw is like git but returns the exit code and combined output instead of
// an error for a non-zero exit.
func (r *Repo) gitRaw(ctx context.Context, dir string, env []string, args ...string) (execResult, error) {
	return runCmd(ctx, dir, append(r.gitEnv[:len(r.gitEnv):len(r.gitEnv)], env...), gitTimeout, nil, "git", args...)
}

// Repo is an opened repository: where the shared queue lives, which worktree
// is main's, and the config.
type Repo struct {
	commonDir string // absolute `git rev-parse --git-common-dir`
	mqDir     string // <commonDir>/mq
	root      string // main worktree: where mq.json lives and hooks run
	cfg       Config
	gitEnv    []string     // child env, with a merge identity if git has none
	out       func(string) // progress lines, nil = silent
	stream    io.Writer    // live child output (verify etc.), nil = captured only
}

// Stream sends the live output of install/verify/risk/hook commands to w, in
// addition to capturing it for results. Nil (the default) keeps it quiet.
func (r *Repo) Stream(w io.Writer) { r.stream = w }

// Config returns the effective configuration.
func (r *Repo) Config() Config { return r.cfg }

// MqDir is the shared state directory (<git-common-dir>/mq).
func (r *Repo) MqDir() string { return r.mqDir }

// Root is the main worktree.
func (r *Repo) Root() string { return r.root }

func (r *Repo) logf(format string, a ...any) {
	if r.out != nil {
		r.out(fmt.Sprintf("mq: "+format+"\n", a...))
	}
}

func (r *Repo) workDir() string {
	w := r.cfg.WorkDir
	if w == "" {
		return filepath.Join(r.root, ".worktrees", ".mq")
	}
	if !filepath.IsAbs(w) {
		return filepath.Join(r.root, w)
	}
	return w
}

// Open finds the repo containing dir. State lives under the git common dir, so
// every worktree of the repo sees the same queue and lock.
func Open(dir string, progress io.Writer) (*Repo, error) {
	r := &Repo{gitEnv: childEnv()}
	if progress != nil {
		r.out = func(s string) { _, _ = progress.Write([]byte(s)) }
	}
	ctx := context.Background()

	common, err := r.git(ctx, dir, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return nil, fmt.Errorf("not inside a git repository: %w", err)
	}
	r.commonDir = common
	r.mqDir = filepath.Join(common, "mq")

	// The main worktree is the first entry of `git worktree list`.
	list, err := r.git(ctx, dir, "worktree", "list", "--porcelain")
	if err != nil {
		return nil, err
	}
	first, _, _ := strings.Cut(list, "\n\n")
	for _, line := range strings.Split(first, "\n") {
		if p, ok := strings.CutPrefix(line, "worktree "); ok {
			r.root = p
		}
		if line == "bare" {
			return nil, fmt.Errorf("bare repositories are not supported: mq needs a main worktree")
		}
	}
	if r.root == "" {
		return nil, fmt.Errorf("could not locate the main worktree")
	}

	r.cfg, err = LoadConfig(r.root)
	if err != nil {
		return nil, err
	}

	// Merge commits need an identity even on a machine with none configured.
	if _, err := r.git(ctx, r.root, "config", "user.email"); err != nil {
		r.gitEnv = append(r.gitEnv, "GIT_AUTHOR_NAME=mq", "GIT_AUTHOR_EMAIL=mq@localhost",
			"GIT_COMMITTER_NAME=mq", "GIT_COMMITTER_EMAIL=mq@localhost")
	}
	return r, nil
}

// refSha resolves a ref to a commit sha.
func (r *Repo) refSha(ctx context.Context, ref string) (string, error) {
	return r.git(ctx, r.root, "rev-parse", "--verify", "--quiet", ref+"^{commit}")
}

// ensureMainWorktreeClean refuses to run if tracked files in the main worktree
// are modified: mq syncs that checkout after moving main and must not clobber
// someone's edits.
func (r *Repo) ensureMainWorktreeClean(ctx context.Context) error {
	st, err := r.git(ctx, r.root, "status", "--porcelain", "--untracked-files=no")
	if err != nil {
		return err
	}
	if st != "" {
		return fmt.Errorf("the main worktree (%s) has uncommitted changes to tracked files; nobody edits it, clean it up (git -C %s status) and rerun:\n%s", r.root, r.root, st)
	}
	return nil
}

// syncMainWorktree brings the main worktree's index and files up to date after
// the ref moved from old to new, if that worktree has main checked out.
func (r *Repo) syncMainWorktree(ctx context.Context, old, new string) string {
	head, err := r.git(ctx, r.root, "symbolic-ref", "-q", "HEAD")
	if err != nil || head != "refs/heads/"+r.cfg.MainBranch {
		return "skipped"
	}
	if _, err := r.git(ctx, r.root, "read-tree", "-m", "-u", old, new); err != nil {
		return "failed: " + err.Error()
	}
	return "ok"
}

func (r *Repo) mkMqDir() error { return os.MkdirAll(r.mqDir, 0o755) }

// CurrentBranch is the branch checked out in dir (a worktree).
func CurrentBranch(dir string) (string, error) {
	res, err := runCmd(context.Background(), dir, childEnv(), 0, nil, "git", "symbolic-ref", "--short", "-q", "HEAD")
	if err != nil {
		return "", err
	}
	if res.ExitCode != 0 {
		return "", fmt.Errorf("detached HEAD")
	}
	return strings.TrimSpace(res.Stdout), nil
}

// validBranch refuses anything that is not a plain, existing local branch name.
// Names end up in file names, commit messages and the queue file, so they must
// pass git's own ref-format rules before anything else touches them.
func (r *Repo) validBranch(ctx context.Context, b string) error {
	if b == "" || strings.HasPrefix(b, "-") {
		return fmt.Errorf("%q is not a valid branch name", b)
	}
	out, err := r.git(ctx, r.root, "check-ref-format", "--branch", b)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || out != b { // out != b: @{-1}-style shorthand
		return fmt.Errorf("%q is not a valid branch name", b)
	}
	ex, err := r.gitRaw(ctx, r.root, nil, "show-ref", "--verify", "--quiet", "refs/heads/"+b)
	if err != nil {
		return err
	}
	if ex.ExitCode != 0 {
		return fmt.Errorf("no local branch %q", b)
	}
	return nil
}

// preflightUntracked fails if landing base..new would have the main worktree's
// checkout update overwrite files that exist there untracked (or collide with
// them as file vs directory). Only relevant when that worktree has main checked
// out; it is an infrastructure error, not a rejection of the branch.
func (r *Repo) preflightUntracked(ctx context.Context, base, new string) error {
	head, err := r.git(ctx, r.root, "symbolic-ref", "-q", "HEAD")
	if err != nil || head != "refs/heads/"+r.cfg.MainBranch {
		return nil
	}
	ex, err := r.gitRaw(ctx, r.root, nil, "diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", base, new)
	if err != nil {
		return err
	}
	if ex.ExitCode != 0 {
		return fmt.Errorf("listing added paths: %s", strings.TrimSpace(ex.Output))
	}
	var clashes []string
	for _, p := range strings.Split(ex.Stdout, "\x00") {
		if p == "" {
			continue
		}
		parts := strings.Split(p, "/")
		for i := range parts {
			cur := filepath.Join(r.root, filepath.Join(parts[:i+1]...))
			fi, err := os.Lstat(cur)
			if err != nil {
				break
			}
			// Existing final path, or an existing non-directory parent.
			if i == len(parts)-1 || !fi.IsDir() {
				clashes = append(clashes, p)
				break
			}
		}
	}
	if len(clashes) == 0 {
		return nil
	}
	shown := clashes
	if len(shown) > 20 {
		shown = append(shown[:20:20], fmt.Sprintf("... and %d more", len(clashes)-20))
	}
	return fmt.Errorf("landing this branch would overwrite files that exist untracked in the main worktree (%s); move or delete them. The branch stays queued:\n  %s",
		r.root, strings.Join(shown, "\n  "))
}
