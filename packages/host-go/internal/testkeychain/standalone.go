//go:build gian_test_keychain

package testkeychain

// The Node integration harness builds an executable, not a Go test binary.
func init() { standaloneTest = true }
