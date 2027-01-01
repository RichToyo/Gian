package agentlaunch

import "errors"

func ExecRuntime(string, []string) error {
	return errors.New("agent runtime launcher requires a POSIX host")
}
