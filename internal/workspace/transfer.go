package workspace

import (
	"crypto/sha256"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/sunerien/mnemic/internal/legacy"
	"github.com/sunerien/mnemic/internal/memory"
)

// TransferOptions may only be supplied by the local operator before listening.
type TransferOptions struct{ BackupTo, ImportFrom, SourceID string }

type endpoint struct{ path, parentKey string }
type Transfers struct {
	backup, input     endpoint
	sourceID, fileKey string
	digest            [sha256.Size]byte
}

func pinEndpoint(grants []Grant, path string) (endpoint, error) {
	if len(grants) == 0 || !filepath.IsAbs(path) || filepath.Clean(path) != path || !displayable(path) || filepath.Dir(path) == path {
		return endpoint{}, memory.ErrInvalid
	}
	// Check names and filesystem identities. Case-insensitive volumes can
	// resolve different spellings of one approved workspace to the same inode.
	protected := make(map[string]bool)
	for _, g := range grants {
		protected[g.current.RootKey] = true
	}
	if st, err := os.Stat(grants[0].home); err == nil {
		if id, e := identity(st); e == nil {
			protected[id] = true
		}
	}
	for p := path; filepath.Dir(p) != p; p = filepath.Dir(p) {
		if strings.EqualFold(filepath.Base(p), folder) || strings.EqualFold(p, grants[0].home) {
			return endpoint{}, memory.ErrUnsafe
		}
		for _, g := range grants {
			if strings.EqualFold(p, g.choice.Path) {
				return endpoint{}, memory.ErrUnsafe
			}
		}
		if st, err := os.Lstat(p); err == nil && st.IsDir() {
			if id, e := identity(st); e == nil && protected[id] {
				return endpoint{}, memory.ErrUnsafe
			}
		}
	}
	parent := filepath.Dir(path)
	key, err := rootKey(parent)
	if err != nil {
		return endpoint{}, err
	}
	return endpoint{path, key}, nil
}

func (e endpoint) valid() bool {
	if e.path == "" {
		return false
	}
	key, err := rootKey(filepath.Dir(e.path))
	return err == nil && key == e.parentKey
}

// ApproveTransfers pins the input at startup so a subsequent replacement
// cannot turn a management session into a browser for arbitrary local files.
func ApproveTransfers(grants []Grant, opts TransferOptions) (Transfers, error) {
	var t Transfers
	if opts.BackupTo != "" {
		e, err := pinEndpoint(grants, opts.BackupTo)
		if err != nil {
			return Transfers{}, err
		}
		t.backup = e
		if _, err = t.Destination(); err != nil {
			return Transfers{}, err
		}
	}
	if opts.ImportFrom != "" || opts.SourceID != "" {
		if !memory.ValidID(opts.SourceID) {
			return Transfers{}, memory.ErrInvalid
		}
		e, err := pinEndpoint(grants, opts.ImportFrom)
		if err != nil {
			return Transfers{}, err
		}
		t.input = e
		t.sourceID = opts.SourceID
		t.fileKey, err = inspect(e.path, false)
		if err != nil {
			return Transfers{}, memory.ErrUnsafe
		}
		data, err := t.read()
		if err != nil {
			return Transfers{}, err
		}
		t.digest = sha256.Sum256(data)
	}
	return t, nil
}

func (t Transfers) CanBackup() bool { return t.backup.path != "" }
func (t Transfers) CanImport() bool { return t.input.path != "" }

func (t Transfers) Destination() (string, error) {
	if t.backup.valid() {
		if _, err := os.Lstat(t.backup.path); os.IsNotExist(err) {
			return t.backup.path, nil
		}
	}
	return "", memory.ErrConflict
}

func (t Transfers) read() ([]byte, error) {
	if !t.input.valid() {
		return nil, memory.ErrUnsafe
	}
	path := t.input.path
	before, err := inspect(path, false)
	if err != nil || before != t.fileKey {
		return nil, memory.ErrUnsafe
	}
	f, err := openInput(path)
	if err != nil {
		return nil, memory.ErrUnsafe
	}
	defer f.Close()
	valid := func(info os.FileInfo, err error) bool {
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > legacy.MaxBytes {
			return false
		}
		key, err := identity(info)
		return err == nil && key == t.fileKey
	}
	if !valid(f.Stat()) {
		return nil, memory.ErrUnsafe
	}
	data, err := io.ReadAll(io.LimitReader(f, legacy.MaxBytes+1))
	if err != nil || len(data) > legacy.MaxBytes || !valid(f.Stat()) || !valid(os.Lstat(path)) || !t.input.valid() {
		return nil, memory.ErrUnsafe
	}
	return data, nil
}

// ReadImport returns the exact bytes to validate and use. Never reopen by
// filename after the digest check, even on the confirmed write path.
func (t Transfers) ReadImport() (data []byte, sourceID, name string, err error) {
	data, err = t.read()
	if err != nil || sha256.Sum256(data) != t.digest {
		return nil, "", "", memory.ErrConflict
	}
	return data, t.sourceID, filepath.Base(t.input.path), nil
}
