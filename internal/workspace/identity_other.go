//go:build !darwin && !linux

package workspace

import (
	"os"

	"github.com/sunerien/mnemic/internal/memory"
)

func identity(os.FileInfo) (string, error) { return "", memory.ErrUnsafe }

func openInput(string) (*os.File, error) { return nil, memory.ErrUnsafe }

func lock(*os.File) error { return memory.ErrUnsafe }
