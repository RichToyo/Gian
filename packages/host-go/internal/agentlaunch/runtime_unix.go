//go:build !windows

package agentlaunch

import (
	"os"
	"strings"
	"syscall"
)

// ExecRuntime replaces the launcher so process groups, signals and stdio stay
// owned by the existing proxy supervisor. No user argument is evaluated by a shell.
func ExecRuntime(encoded string, args []string) error {
	binary, argv, err := RuntimeCommand(encoded, args)
	if err != nil {
		return err
	}
	var env []string
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, EnvVarCustomArgs+"=") {
			env = append(env, entry)
		}
	}
	return syscall.Exec(binary, append([]string{binary}, argv...), env)
}
