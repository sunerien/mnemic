//go:build darwin || linux

package workspace

import (
	"fmt"
	"os"
	"syscall"

	"github.com/sunerien/mnemic/internal/memory"
)

// File identity remains stable across writes. Copies at a reused path must
// still be confirmed locally, even if their config and UUID match.
func identity(info os.FileInfo) (string, error) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(st.Uid) != os.Geteuid() || (!info.IsDir() && st.Nlink != 1) {
		return "", memory.ErrUnsafe
	}
	return fmt.Sprintf("%d:%d", st.Dev, st.Ino), nil
}

func openInput(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
}

func lock(dir *os.File) error { return syscall.Flock(int(dir.Fd()), syscall.LOCK_EX) }
