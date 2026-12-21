//go:build !unix

package agentlaunch

import "os/exec"

func configureProbeProcessGroup(_ *exec.Cmd) {}
