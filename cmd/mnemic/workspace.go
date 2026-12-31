package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"

	"github.com/sunerien/mnemic/internal/memory"
)

// Bind once, before opening the store. Inspect only marker metadata. A worktree's
// .git file must never redirect this process to a location chosen by the repo.
func workspaceProject() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", memory.ErrUnsafe
	}
	cwd, err = filepath.EvalSymlinks(cwd)
	if err != nil {
		return "", memory.ErrUnsafe
	}
	root := cwd
	for dir := cwd; ; dir = filepath.Dir(dir) {
		marker, err := os.Lstat(filepath.Join(dir, ".git"))
		if err == nil {
			if !marker.IsDir() && !marker.Mode().IsRegular() {
				return "", memory.ErrUnsafe
			}
			root = dir
			break
		}
		if !os.IsNotExist(err) {
			return "", memory.ErrUnsafe
		}
		if filepath.Dir(dir) == dir {
			break
		}
	}
	digest := sha256.Sum256([]byte(root))
	return "ws-" + hex.EncodeToString(digest[:16]), nil
}
