package connector

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// connectorDir returns <dataDir>/bots/<botId>/connectors/<connectorId>.
func connectorDir(dataDir, botID, connectorID string) (string, error) {
	if strings.TrimSpace(dataDir) == "" {
		return "", fmt.Errorf("%w: dataDir is required", ErrInvalidArgument)
	}
	if !isSafeSegment(botID) || !isSafeSegment(connectorID) {
		return "", fmt.Errorf("%w: invalid bot or connector id", ErrInvalidArgument)
	}
	return filepath.Join(dataDir, "bots", botID, "connectors", connectorID), nil
}

func isSafeSegment(s string) bool {
	if s == "" || len(s) > 128 || s == "." || s == ".." {
		return false
	}
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			continue
		}
		return false
	}
	return true
}

// openConnectorRoot opens a kernel-confined os.Root rooted at
// <dataDir>/bots/<botId>/connectors/<connectorId>, checking Lstat on every path
// component from dataDir downward so symlinks can NEVER redirect credential files
// or executable scripts outside the intended directory (P0-2).
func openConnectorRoot(dataDir, botID, connectorID string, createDirs bool) (*os.Root, string, error) {
	absDir, err := connectorDir(dataDir, botID, connectorID)
	if err != nil {
		return nil, "", err
	}
	if createDirs {
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			return nil, "", err
		}
	}
	cur, err := os.OpenRoot(dataDir)
	if err != nil {
		return nil, "", err
	}

	for _, seg := range []string{"bots", botID, "connectors", connectorID} {
		info, lErr := cur.Lstat(seg)
		if lErr != nil {
			if os.IsNotExist(lErr) && createDirs {
				if mErr := cur.Mkdir(seg, 0o700); mErr != nil && !os.IsExist(mErr) {
					_ = cur.Close()
					return nil, "", mErr
				}
				info, lErr = cur.Lstat(seg)
				if lErr != nil {
					_ = cur.Close()
					return nil, "", lErr
				}
			} else {
				_ = cur.Close()
				return nil, "", lErr
			}
		}
		if info.Mode()&os.ModeSymlink != 0 {
			_ = cur.Close()
			return nil, "", fmt.Errorf("%w: symlink rejected in connector path (%s)", ErrInvalidArgument, seg)
		}
		if !info.IsDir() {
			_ = cur.Close()
			return nil, "", fmt.Errorf("%w: non-directory in connector path (%s)", ErrInvalidArgument, seg)
		}
		next, oErr := cur.OpenRoot(seg)
		_ = cur.Close()
		if oErr != nil {
			return nil, "", fmt.Errorf("%w: cannot confine connector directory %s: %v", ErrInvalidArgument, seg, oErr)
		}
		cur = next
	}
	return cur, absDir, nil
}

// ShellSingleQuote safely single-quotes a path for POSIX /bin/sh matching TS connector-files.ts (P2-3).
func ShellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// writeCredentialFile stages <dir>/<version> with mode 0600, O_EXCL|O_NOFOLLOW, and fsync
// strictly inside a descriptor-rooted os.Root BEFORE committing to SQLite (P0-2).
func writeCredentialFile(dataDir, botID, connectorID, version, rawToken string) (string, error) {
	if !isSafeSegment(version) {
		return "", fmt.Errorf("%w: invalid credential version", ErrInvalidArgument)
	}
	root, absDir, err := openConnectorRoot(dataDir, botID, connectorID, true)
	if err != nil {
		return "", err
	}
	defer func() { _ = root.Close() }()

	f, err := root.OpenFile(version, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return "", fmt.Errorf("connector files: create credential file: %w", err)
	}
	content := fmt.Sprintf("Authorization: Bearer %s\n", rawToken)
	if _, err := f.WriteString(content); err != nil {
		_ = f.Close()
		_ = root.Remove(version)
		return "", fmt.Errorf("connector files: write credential file: %w", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = root.Remove(version)
		return "", fmt.Errorf("connector files: sync credential file: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = root.Remove(version)
		return "", err
	}
	return filepath.Join(absDir, version), nil
}

// writeSendScript atomically writes <dir>/send (mode 0700) using descriptor-rooted
// os.Root O_CREATE|O_EXCL|O_NOFOLLOW staging, fsync, and root-relative Rename (P0-2, P2-3).
func writeSendScript(dataDir, botID, connectorID, version, socketPath string) (string, error) {
	if !isSafeSegment(version) {
		return "", fmt.Errorf("%w: invalid credential version", ErrInvalidArgument)
	}
	root, absDir, err := openConnectorRoot(dataDir, botID, connectorID, true)
	if err != nil {
		return "", err
	}
	defer func() { _ = root.Close() }()

	// Reject pre-planted symlink at final "send" target.
	if info, lErr := root.Lstat("send"); lErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return "", fmt.Errorf("%w: send script destination cannot be a symlink or non-regular file", ErrInvalidArgument)
		}
	} else if !os.IsNotExist(lErr) {
		return "", lErr
	}

	dirPrefix := absDir
	if !strings.HasSuffix(dirPrefix, string(filepath.Separator)) {
		dirPrefix += string(filepath.Separator)
	}

	// Exact contract format: --header @'<dir>/'"$version" (no space between single-quoted dir and "$version")
	script := fmt.Sprintf(`#!/bin/sh
set -eu
version=$(/usr/bin/curl -q --noproxy "*" --silent --show-error --fail --max-time 30 --unix-socket %s http://localhost/integrations/pa/versions/%s)
case "$version" in ""|*[!0-9a-f-]*) exit 1;; esac
exec /usr/bin/curl -q --noproxy "*" --silent --show-error --fail --max-time 30 --unix-socket %s --header @%s"$version" --header 'Content-Type: application/json' --data-binary @- http://localhost/integrations/pa/events
`, ShellSingleQuote(socketPath), connectorID, ShellSingleQuote(socketPath), ShellSingleQuote(dirPrefix))

	stageName := version + ".send"
	f, err := root.OpenFile(stageName, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o700)
	if err != nil {
		return "", fmt.Errorf("connector files: create send script stage: %w", err)
	}
	if _, err := f.WriteString(script); err != nil {
		_ = f.Close()
		_ = root.Remove(stageName)
		return "", fmt.Errorf("connector files: write send script: %w", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = root.Remove(stageName)
		return "", fmt.Errorf("connector files: sync send script: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = root.Remove(stageName)
		return "", err
	}
	if err := root.Rename(stageName, "send"); err != nil {
		_ = root.Remove(stageName)
		return "", fmt.Errorf("connector files: rename send script: %w", err)
	}
	return filepath.Join(absDir, "send"), nil
}

// commands returns what a script runs to send an event it writes to stdin: the
// send script, and the same as one curl over the socket. Both read the token
// from its file, so it is on no command line. Without the files there are none.
func (s *Service) commands(b Binding) (send, curl string) {
	if b.RevokedAt != "" || !isSafeSegment(b.CredentialVersion) {
		return "", ""
	}
	root, dir, err := openConnectorRoot(s.dataDir, b.BotID, b.ID, false)
	if err != nil {
		return "", ""
	}
	defer func() { _ = root.Close() }()
	there := func(name string) bool {
		info, err := root.Lstat(name)
		return err == nil && info.Mode().IsRegular()
	}
	if !there(b.CredentialVersion) {
		return "", ""
	}
	if there("send") {
		send = ShellSingleQuote(filepath.Join(dir, "send"))
	}
	curl = fmt.Sprintf(`curl -sS --fail --noproxy '*' --unix-socket %s -H @%s -H 'Content-Type: application/json' --data-binary @- http://localhost/integrations/pa/events`,
		ShellSingleQuote(s.socketPath), ShellSingleQuote(filepath.Join(dir, b.CredentialVersion)))
	return send, curl
}

// removeCredentialFileConfined removes a credential file strictly inside its jailed connector os.Root (P0-2).
func removeCredentialFileConfined(dataDir, botID, connectorID, filename string) {
	if !isSafeSegment(filename) {
		return
	}
	root, _, err := openConnectorRoot(dataDir, botID, connectorID, false)
	if err != nil {
		return
	}
	defer func() { _ = root.Close() }()
	_ = root.Remove(filename)
}

// removeConnectorFilesConfined removes all staged files inside a connector directory safely via os.Root (P0-2).
func removeConnectorFilesConfined(dataDir, botID, connectorID string) {
	root, _, err := openConnectorRoot(dataDir, botID, connectorID, false)
	if err != nil {
		return
	}
	defer func() { _ = root.Close() }()
	d, err := root.Open(".")
	if err != nil {
		return
	}
	entries, _ := d.ReadDir(-1)
	_ = d.Close()
	for _, de := range entries {
		_ = root.Remove(de.Name())
	}
}
