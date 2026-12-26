package connector

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"sync"
	"syscall"
	"time"
)

// baseEnv is what every command gets, as agents and the MCP SDKs do it: enough
// for npx, uvx and docker to find their folders. The rest of the Host's own
// environment stays out, unless the entry names it.
var baseEnv = []string{"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "LANG"}

// launchEnv reads the variables for a command. Results carry the names of the
// ones the entry asks for, never a value.
func launchEnv(c ExternalConnector) (env, passed, missing, values []string) {
	for _, key := range baseEnv {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	for _, key := range c.EnvKeys {
		value, ok := os.LookupEnv(key)
		switch {
		case !ok:
			missing = append(missing, key)
		case slices.Contains(baseEnv, key):
			passed = append(passed, key)
		default:
			env, passed, values = append(env, key+"="+value), append(passed, key), append(values, value)
		}
	}
	return env, passed, missing, values
}

func probeStdio(ctx context.Context, c ExternalConnector) ([]ToolSummary, error) {
	if ctx.Err() != nil {
		return nil, errors.New("probe canceled")
	}
	cmd := exec.Command(c.Command, c.Args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// Do not inherit the Host environment or attach stderr to Host logs.
	var secrets []string
	cmd.Env, _, _, secrets = launchEnv(c)

	startErr := probeFailure{reason: "no_start", text: "could not start executable"}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, startErr
	}
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, startErr
	}
	defer stdout.Close()
	if err := cmd.Start(); err != nil {
		return nil, startErr
	}
	// Keep the leader unreaped until escalation so its process group cannot
	// be reused. A child may still hold the pipes after the leader exits.
	stop := sync.OnceFunc(func() {
		group := -cmd.Process.Pid
		_ = syscall.Kill(group, syscall.SIGTERM)
		time.Sleep(100 * time.Millisecond)
		_ = syscall.Kill(group, syscall.SIGKILL)
		_ = stdin.Close()
		_ = stdout.Close()
		_ = cmd.Wait()
	})
	cancelStop := context.AfterFunc(ctx, stop)
	defer func() {
		cancelStop()
		stop()
	}()

	ended := false
	enc := json.NewEncoder(stdin)
	reader := &io.LimitedReader{R: stdout, N: MaxRPCBodyBytes + 1}
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(nil, MaxRPCBodyBytes)
	exchange := func(req probeRequest, _ string) (json.RawMessage, error) {
		if err := enc.Encode(req); err != nil || req.ID == "" {
			ended = err != nil
			return nil, err
		}
		for scanner.Scan() {
			if reader.N == 0 || ctx.Err() != nil {
				return nil, errInvalidReply
			}
			msg := readMessage(scanner.Bytes(), req.ID)
			if msg.reply != nil {
				if err := enc.Encode(msg.reply); err != nil {
					ended = true
					return nil, err
				}
			} else if msg.failed {
				return nil, errInvalidReply
			} else if msg.result != nil {
				return msg.result, nil
			}
		}
		ended = scanner.Err() == nil && reader.N > 0
		return nil, errInvalidReply
	}
	tools, err := probeMCP(exchange, true)
	if err != nil && ended && cancelStop() {
		// It closed its pipes without an answer: let it end, for its exit code.
		_ = stdin.Close()
		hurry := time.AfterFunc(time.Second, func() { _ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) })
		_ = cmd.Wait()
		hurry.Stop()
		if code := cmd.ProcessState.ExitCode(); code >= 0 {
			err = probeFailure{reason: "exited", text: fmt.Sprintf("the command ended with exit code %d", code), exit: code}
		}
	}
	if err != nil {
		return nil, err
	}
	return publicTools(tools, secrets...), nil
}
