// Package testkeychain supplies a process-local security command double for
// Host tests, including tests that import the vault through another package.
package testkeychain

import (
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
)

var (
	standaloneTest bool
	items          sync.Map
)

func Enabled() bool {
	return standaloneTest || (testing.Testing() && os.Getenv("GIAN_TEST_OS_KEYCHAIN") != "1")
}

// Run implements only the two Host runners' command shapes. Unknown operations
// fail closed and can never fall through to a real Keychain command.
func Run(args []string, stdin string) (string, int, error) {
	if len(args) == 1 && args[0] == "default-keychain" {
		return "memory", 0, nil
	}
	if len(args) == 1 && args[0] == "-i" {
		fields := strings.Fields(stdin)
		update := len(fields) == 8 && fields[1] == "-U"
		if update {
			fields = fields[1:]
		}
		if len(fields) == 7 && fields[1] == "-s" && fields[3] == "-a" && fields[5] == "-w" && strings.HasPrefix(stdin, "add-generic-password ") {
			key := [2]string{fields[2], fields[4]}
			if update {
				items.Store(key, fields[6])
			} else if _, exists := items.LoadOrStore(key, fields[6]); exists {
				return "", 1, errors.New("duplicate item")
			}
			return "", 0, nil
		}
	}
	if len(args) >= 5 && args[1] == "-s" && args[3] == "-a" {
		key := [2]string{args[2], args[4]}
		switch args[0] {
		case "find-generic-password":
			if val, ok := items.Load(key); ok {
				return val.(string), 0, nil
			}
			return "", 44, errors.New("item not found")
		case "delete-generic-password":
			items.Delete(key)
			return "", 0, nil
		}
	}
	return "", 1, errors.New("unsupported test keychain operation")
}
