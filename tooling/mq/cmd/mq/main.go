// Command mq is the local merge queue: it lands reviewed branches on main one
// at a time, behind a lock, after verify and the risk classifier. See README.md.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"mq/internal/mq"
)

const usage = `mq: local merge queue

usage:
  mq enqueue [<branch>] [--sha <sha>] [--json]
                                   add a branch (default: the current one) to the FIFO;
                                   --sha pins it: mq lands that exact commit or rejects
                                   the entry at step resolve if the branch has moved
  mq run [--json]                  resume hook, then process the queue one branch at a time
  mq status [--json]               queue, lock holder, last results

exit codes: 0 ok, 1 a branch was rejected or left queued (see output), 2 error
state lives in <git-common-dir>/mq, shared by every worktree; config in mq.json at the main worktree root
`

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

// runReport is `mq run --json`: the report plus why the run stopped early.
type runReport struct {
	*mq.RunReport
	Error string `json:"error,omitempty"`
}

func run(args []string, stdout, stderr io.Writer) int {
	var asJSON bool
	var pos []string
	sha, shaSet := "", false
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--sha":
			if i+1 >= len(args) {
				fmt.Fprint(stderr, "mq: --sha needs a value\n")
				return 2
			}
			i++
			sha, shaSet = args[i], true
			continue
		case strings.HasPrefix(a, "--sha="):
			sha, shaSet = strings.TrimPrefix(a, "--sha="), true
			continue
		}
		switch a {
		case "--json":
			asJSON = true
		case "-h", "--help", "help":
			fmt.Fprint(stdout, usage)
			return 0
		default:
			pos = append(pos, a)
		}
	}
	if len(pos) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	cmd, rest := pos[0], pos[1:]

	fail := func(err error) int {
		if asJSON {
			emit(stdout, map[string]string{"error": err.Error()})
		} else {
			fmt.Fprintf(stderr, "mq: %v\n", err)
		}
		return 2
	}
	if shaSet && cmd != "enqueue" {
		fmt.Fprint(stderr, "mq: --sha only applies to enqueue\n")
		return 2
	}
	if shaSet && sha == "" {
		fmt.Fprint(stderr, "mq: --sha needs a value\n")
		return 2
	}
	switch cmd {
	case "enqueue", "run", "status":
	default:
		fmt.Fprintf(stderr, "mq: unknown command %q\n\n%s", cmd, usage)
		return 2
	}

	cwd, err := os.Getwd()
	if err != nil {
		return fail(err)
	}
	r, err := mq.Open(cwd, stderr)
	if err != nil {
		return fail(err)
	}

	switch cmd {
	case "enqueue":
		if len(rest) > 1 {
			return fail(errors.New("enqueue takes one branch"))
		}
		branch := ""
		if len(rest) == 1 {
			branch = rest[0]
		} else if branch, err = mq.CurrentBranch(cwd); err != nil {
			return fail(fmt.Errorf("no branch given and cannot tell the current one: %w", err))
		}
		res, err := r.Enqueue(branch, sha)
		if err != nil {
			return fail(err)
		}
		if asJSON {
			emit(stdout, res)
		} else if res.AlreadyQueued {
			fmt.Fprintf(stdout, "%s is already queued (position %d)\n", res.Branch, res.Position)
		} else if res.Sha != "" {
			fmt.Fprintf(stdout, "queued %s at %s (position %d)\n", res.Branch, res.Sha, res.Position)
		} else {
			fmt.Fprintf(stdout, "queued %s (position %d)\n", res.Branch, res.Position)
		}
		return 0

	case "run":
		if len(rest) > 0 {
			return fail(errors.New("run takes no arguments"))
		}
		if !asJSON {
			r.Stream(stderr)
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
		defer stop()
		rep, runErr := r.Run(ctx)
		code := 0
		for _, res := range rep.Results {
			if res.Status == mq.StatusRejected || res.Status == mq.StatusRequeued {
				code = 1
			}
		}
		if runErr != nil {
			code = 2
		}
		if asJSON {
			out := runReport{RunReport: rep}
			if runErr != nil {
				out.Error = runErr.Error()
			}
			emit(stdout, out)
			return code
		}
		for _, res := range rep.Results {
			fmt.Fprintln(stdout, describe(res))
			if res.Status == mq.StatusRejected {
				fmt.Fprintf(stdout, "  result: %s\n", r.ResultPath(res.Branch))
			}
		}
		if len(rep.Results) == 0 && runErr == nil {
			fmt.Fprintln(stdout, "queue empty")
		}
		if runErr != nil {
			fmt.Fprintf(stderr, "mq: %v\n", runErr)
		}
		return code

	default: // status
		st, err := r.Status()
		if err != nil {
			return fail(err)
		}
		if asJSON {
			emit(stdout, st)
			return 0
		}
		printStatus(stdout, st)
		return 0
	}
}

func emit(w io.Writer, v any) {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

func describe(res mq.Result) string {
	switch res.Status {
	case mq.StatusMerged:
		return fmt.Sprintf("merged    %s  %.8s  risk=%s", res.Branch, res.New, res.RiskLevel)
	case mq.StatusRejected:
		return fmt.Sprintf("rejected  %s  step=%s exit=%d", res.Branch, res.Step, res.ExitCode)
	case mq.StatusSkipped:
		return fmt.Sprintf("skipped   %s  (already in main)", res.Branch)
	default:
		return fmt.Sprintf("%-9s %s  step=%s", res.Status, res.Branch, res.Step)
	}
}

func printStatus(w io.Writer, st *mq.Status) {
	if st.Lock.Held {
		fmt.Fprintf(w, "lock: held by pid %d (%s) since %s\n", st.Lock.PID, orDash(st.Lock.Branch), orDash(st.Lock.Since))
	} else {
		fmt.Fprintln(w, "lock: free")
	}
	fmt.Fprintf(w, "queue (%d):\n", len(st.Queue))
	for i, b := range st.Queue {
		fmt.Fprintf(w, "  %d. %s\n", i+1, b)
	}
	if len(st.Results) > 0 {
		fmt.Fprintln(w, "last results:")
		for _, res := range st.Results {
			fmt.Fprintf(w, "  %s  %s\n", describe(res), strings.TrimSpace(res.FinishedAt))
		}
	}
}

func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}
