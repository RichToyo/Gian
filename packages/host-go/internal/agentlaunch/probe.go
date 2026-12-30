package agentlaunch

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

const defaultProbeTimeout = 5 * time.Second

var semverExtractRe = regexp.MustCompile(`\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b`)

// ProbeInput configures a structured runtime + launch probe.
type ProbeInput struct {
	PluginID            string
	RuntimeKind         string // "managed" or "custom"
	BinaryPath          string
	Launch              PersistedLaunchConfig
	Timeout             time.Duration
	RunningSessionCount int
	RunningSessionIDs   []string
}

// ProbeBinaryResult describes binary existence, executability, and version check.
type ProbeBinaryResult struct {
	OK           bool   `json:"ok"`
	Code         string `json:"code"` // OK, NOT_FOUND, NOT_EXECUTABLE, IS_DIRECTORY, PATH_NOT_ABSOLUTE, VERSION_TIMEOUT, VERSION_FAILED, VERSION_UNPARSEABLE
	Path         string `json:"path"`
	Version      string `json:"version,omitempty"`
	Verification string `json:"verification"` // verified, unverified, incompatible, unknown
	Message      string `json:"message"`
}

// ProbeResult is returned by POST /api/agents/{id}/probe.
type ProbeResult struct {
	OK                  bool              `json:"ok"`
	PluginID            string            `json:"pluginId"`
	RuntimeKind         string            `json:"runtimeKind"`
	Binary              ProbeBinaryResult `json:"binary"`
	Validation          ValidationResult  `json:"validation"`
	RunningSessionCount int               `json:"runningSessionCount"`
	RunningSessionIDs   []string          `json:"runningSessionIds"`
}

// ProbeAgentLaunch checks binary existence/permissions, runs `--version` with a
// bounded timeout, verifies version compatibility against the provider catalog,
// and validates custom launch arguments and environment variables.
func ProbeAgentLaunch(ctx context.Context, in ProbeInput) ProbeResult {
	canon := proxy.CanonicalProviderID(in.PluginID)
	validation := in.Launch.Validate(canon)

	runIDs := in.RunningSessionIDs
	if runIDs == nil {
		runIDs = []string{}
	}
	res := ProbeResult{
		PluginID:            canon,
		RuntimeKind:         in.RuntimeKind,
		Validation:          validation,
		RunningSessionCount: in.RunningSessionCount,
		RunningSessionIDs:   runIDs,
	}

	binPath := strings.TrimSpace(in.BinaryPath)
	if binPath == "" {
		res.Binary = ProbeBinaryResult{
			OK:           false,
			Code:         "NOT_FOUND",
			Path:         "",
			Verification: "unknown",
			Message:      "No runtime binary found for this agent.",
		}
		res.OK = false
		return res
	}
	if !filepath.IsAbs(binPath) {
		res.Binary = ProbeBinaryResult{
			OK:           false,
			Code:         "PATH_NOT_ABSOLUTE",
			Path:         binPath,
			Verification: "unknown",
			Message:      "Runtime path must be an absolute path.",
		}
		res.OK = false
		return res
	}
	info, err := os.Stat(binPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			res.Binary = ProbeBinaryResult{
				OK:           false,
				Code:         "NOT_FOUND",
				Path:         binPath,
				Verification: "unknown",
				Message:      "Nothing at this path.",
			}
		} else {
			res.Binary = ProbeBinaryResult{
				OK:           false,
				Code:         "NOT_FOUND",
				Path:         binPath,
				Verification: "unknown",
				Message:      fmt.Sprintf("Unable to access runtime path: %v", err),
			}
		}
		res.OK = false
		return res
	}
	if info.IsDir() {
		res.Binary = ProbeBinaryResult{
			OK:           false,
			Code:         "IS_DIRECTORY",
			Path:         binPath,
			Verification: "unknown",
			Message:      "Runtime path points to a directory, not an executable file.",
		}
		res.OK = false
		return res
	}
	nodeEntry := canon == "com.zhipu.zcode" && filepath.Ext(binPath) == ".cjs"
	if !info.Mode().IsRegular() || (!nodeEntry && info.Mode().Perm()&0o111 == 0) {
		res.Binary = ProbeBinaryResult{
			OK:           false,
			Code:         "NOT_EXECUTABLE",
			Path:         binPath,
			Verification: "unknown",
			Message:      "File is not executable.",
		}
		res.OK = false
		return res
	}

	timeout := in.Timeout
	if timeout <= 0 {
		timeout = defaultProbeTimeout
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	command, args := binPath, []string{"--version"}
	if nodeEntry {
		command = proxy.ResolveNodeBinary(os.Getenv)
		if command == "" {
			res.Binary = ProbeBinaryResult{Code: "NOT_FOUND", Path: binPath, Verification: "unknown", Message: "ZCode requires Node.js."}
			return res
		}
		args = []string{binPath, "--version"}
	}
	cmd := exec.CommandContext(probeCtx, command, args...)
	cmd.Env = config.SanitizeChildEnv(os.Environ())
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, runErr := proxy.ProbeOutput(cmd)
	if runErr != nil {
		if errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
			res.Binary = ProbeBinaryResult{
				OK:           false,
				Code:         "VERSION_TIMEOUT",
				Path:         binPath,
				Verification: "unknown",
				Message:      "Timed out while running --version.",
			}
			res.OK = false
			return res
		}
		res.Binary = ProbeBinaryResult{
			OK:           false,
			Code:         "VERSION_FAILED",
			Path:         binPath,
			Verification: "unknown",
			Message:      fmt.Sprintf("Running --version failed: %v", runErr),
		}
		res.OK = false
		return res
	}

	combined := strings.TrimSpace(string(stdout) + "\n" + stderr.String())
	ver := ExtractSemver(combined)
	if canon == "com.zhipu.zcode" && (!nodeEntry || ver != proxy.ZCodeCLIVersion) {
		res.Binary = ProbeBinaryResult{Code: "VERSION_FAILED", Path: binPath, Version: ver, Verification: "incompatible",
			Message: "Select the pinned ZCode CLI " + proxy.ZCodeCLIVersion + " Node entry."}
		return res
	}
	if ver == "" {
		res.Binary = ProbeBinaryResult{
			OK:           true,
			Code:         "VERSION_UNPARSEABLE",
			Path:         binPath,
			Verification: "unverified",
			Message:      "Executable responded, but version could not be parsed.",
		}
		res.OK = validation.Valid
		return res
	}

	verification := CheckVersionVerification(canon, ver)
	msg := fmt.Sprintf("Found %s", ver)
	switch verification {
	case "verified":
		msg = fmt.Sprintf("Found %s (verified for Gian)", ver)
	case "unverified":
		msg = fmt.Sprintf("Found %s (not yet verified by Gian)", ver)
	case "incompatible":
		msg = fmt.Sprintf("Found %s (below minimum supported version)", ver)
	}

	res.Binary = ProbeBinaryResult{
		OK:           verification != "incompatible",
		Code:         "OK",
		Path:         binPath,
		Version:      ver,
		Verification: verification,
		Message:      msg,
	}
	res.OK = res.Binary.OK && validation.Valid
	return res
}

// ExtractSemver extracts the first semantic version token from CLI --version output.
func ExtractSemver(output string) string {
	m := semverExtractRe.FindStringSubmatch(output)
	if len(m) < 2 {
		return ""
	}
	return m[1]
}

// CheckVersionVerification compares version against the provider's verified range.
func CheckVersionVerification(pluginID, version string) string {
	cat := CatalogForProvider(pluginID)
	if cat.VerifiedVersionMin == "" {
		return "unverified"
	}
	if compareSemver(version, cat.VerifiedVersionMin) < 0 {
		return "incompatible"
	}
	if cat.VerifiedVersionMax != "" && compareSemver(version, cat.VerifiedVersionMax) > 0 {
		return "unverified"
	}
	return "verified"
}

func compareSemver(a, b string) int {
	pa := parseSemverCore(a)
	pb := parseSemverCore(b)
	for i := 0; i < 3; i++ {
		if pa[i] < pb[i] {
			return -1
		}
		if pa[i] > pb[i] {
			return 1
		}
	}
	return 0
}

func parseSemverCore(v string) [3]int {
	core, _, _ := strings.Cut(strings.TrimPrefix(strings.TrimSpace(v), "v"), "-")
	parts := strings.Split(core, ".")
	var out [3]int
	for i := 0; i < 3 && i < len(parts); i++ {
		n, _ := strconv.Atoi(parts[i])
		out[i] = n
	}
	return out
}
