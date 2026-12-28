package catalog

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

// Only the expensive byte checks are reusable. Every status lookup still parses
// fresh metadata and checks the signed catalog and its complete generation tuple.
// A nil cache is a mandatory deep check (launch, installation or rollback).
type verificationScope struct {
	cache      *sync.Map
	plugin     string
	generation [32]byte
}

type verifiedTree struct {
	mu          sync.Mutex
	generation  [32]byte
	dir, digest string
	files       []treeStat
}

type treeStat struct {
	path string
	info os.FileInfo
}

func (m *Manager) invalidateVerification(plugin string) {
	m.verifiedTrees.Range(func(key, _ any) bool {
		if key.([2]string)[0] == plugin {
			m.verifiedTrees.Delete(key)
		}
		return true
	})
}

func sameStat(a, b treeStat) bool {
	return a.path == b.path && a.info.Mode() == b.info.Mode() && a.info.Size() == b.info.Size() &&
		a.info.ModTime().Equal(b.info.ModTime()) && os.SameFile(a.info, b.info) && sameChangeTime(a.info, b.info)
}

func snapshotTree(dir string) ([]treeStat, error) {
	var files []treeStat
	err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if len(files) > ManagedFingerprintMaxEntries || strings.Count(path[len(dir):], string(filepath.Separator)) > ManagedFingerprintMaxDepth {
			return ErrArchiveLimit
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() && !info.IsDir() {
			return ErrPathTraversal
		}
		files = append(files, treeStat{path, info})
		return nil
	})
	return files, err
}

func (v verificationScope) check(component, dir, digest string, verify func() error) error {
	if v.cache == nil {
		return verify()
	}
	// One current tree per component, not an unbounded history of generations.
	slot, _ := v.cache.LoadOrStore([2]string{v.plugin, component}, &verifiedTree{})
	tree := slot.(*verifiedTree)
	tree.mu.Lock()
	defer tree.mu.Unlock()
	before, err := snapshotTree(dir)
	if err == nil && tree.generation == v.generation && tree.dir == dir && tree.digest == digest && slices.EqualFunc(before, tree.files, sameStat) {
		return nil
	}
	tree.files = nil
	if checkErr := verify(); checkErr != nil {
		return checkErr
	}
	// The full verifier succeeded; do not cache an incomplete inventory.
	if err != nil {
		return nil
	}
	after, err := snapshotTree(dir)
	if err != nil || !slices.EqualFunc(before, after, sameStat) {
		return fmt.Errorf("%w: tree changed during verification", ErrChecksumMismatch)
	}
	tree.generation, tree.dir, tree.digest, tree.files = v.generation, dir, digest, after
	return nil
}
