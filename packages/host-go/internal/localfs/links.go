package localfs

import (
	"context"
	"os"
	"path/filepath"
	"strings"
)

// All descendant operations go through the same pinned os.Root.
type rootFS interface {
	Name() string
	Lstat(string) (os.FileInfo, error)
	Readlink(string) (string, error)
	OpenRoot(string) (*os.Root, error)
	// LstatIn looks at path, an entry of the open folder here, without
	// opening each folder on the way to it again.
	LstatIn(here *os.Root, path string) (os.FileInfo, error)
}

type pinned struct{ *os.Root }

func (pinned) LstatIn(here *os.Root, path string) (os.FileInfo, error) {
	return here.Lstat(filepath.Base(path))
}

type directory struct {
	rootFS
	home os.FileInfo
}

func newDirectory(root *os.Root, home string) directory {
	info, _ := os.Stat(home)
	return directory{pinned{root}, info}
}

func (d directory) protected(parent os.FileInfo, name string) bool {
	// If home identity cannot be verified, fail closed for these names.
	if d.home != nil && !os.SameFile(parent, d.home) {
		return false
	}
	switch strings.ToLower(name) {
	case "desktop", "documents", "downloads", "movies", "music", "pictures", "library":
		return true
	}
	return false
}

// Inspect the target one component at a time. Stat/EvalSymlinks could enter
// a protected folder through an intermediate link before we could reject it.
func (d directory) linkIsDir(ctx context.Context, link, target string) *bool {
	parent := filepath.Dir(link)
	remaining := target
	info, err := d.Lstat(parent)
	if err != nil {
		return nil
	}
	for steps := 0; steps < 128 && ctx.Err() == nil; steps++ {
		if filepath.IsAbs(remaining) {
			// Never probe an absolute target outside the selected tree.
			if remaining == d.Name() {
				return new(true)
			}
			var ok bool
			remaining, ok = strings.CutPrefix(remaining, strings.TrimSuffix(d.Name(), "/")+"/")
			if !ok {
				return nil
			}
			parent = "."
			info, err = d.Lstat(parent)
			if err != nil {
				return nil
			}
		}
		name, rest, more := strings.Cut(remaining, "/")
		rest = strings.TrimLeft(rest, "/")
		if !info.IsDir() || d.protected(info, name) || (name == ".." && parent == ".") {
			return nil
		}
		path := filepath.Join(parent, name)
		next, err := d.Lstat(path)
		if err != nil {
			return nil
		}
		if next.Mode()&os.ModeSymlink != 0 {
			if ctx.Err() != nil {
				return nil
			}
			remaining, err = d.Readlink(path)
			if err != nil {
				return nil
			}
			if more {
				remaining += "/" + rest
			}
			continue
		}
		if !more {
			return new(next.IsDir())
		}
		parent, info, remaining = path, next, rest
	}
	return nil
}
