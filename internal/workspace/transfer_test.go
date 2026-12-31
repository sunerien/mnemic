package workspace

import (
	"github.com/sunerien/mnemic/internal/legacy"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalTransferRestrictions(t *testing.T) {
	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(parent, "project")
	if err = os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(parent, "home")
	grants, err := ApproveRoots(home, []string{root})
	if err != nil {
		t.Fatal(err)
	}
	hidden := filepath.Join(parent, ".Mnemic")
	if err = os.Mkdir(hidden, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(parent, "private")
	if err = os.WriteFile(file, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(file, file+"-alias"); err != nil {
		t.Fatal(err)
	}
	const id = "01910000-1000-7000-8000-000000000001"
	for _, opts := range []TransferOptions{
		{ImportFrom: file}, {SourceID: id}, {SourceID: "bad", ImportFrom: file}, {ImportFrom: "relative", SourceID: id}, {ImportFrom: file + "-alias", SourceID: id}, {ImportFrom: parent, SourceID: id},
		{BackupTo: filepath.Join(hidden, "private")}, {BackupTo: file}, {BackupTo: "relative"}, {BackupTo: home}, {BackupTo: filepath.Join(root, "snapshot")}, {BackupTo: filepath.Join(parent, "\nunsafe")},
	} {
		if _, err := ApproveTransfers(grants, opts); err == nil {
			t.Fatal("unsafe approval")
		}
	}
	for _, mode := range []string{"perms", "too large", "link"} {
		switch mode {
		case "perms":
			err = os.Chmod(file, 0644)
		case "too large":
			if err = os.Chmod(file, 0600); err == nil {
				err = os.Truncate(file, legacy.MaxBytes+1)
			}
		case "link":
			if err = os.Truncate(file, 5); err == nil {
				err = os.Link(file, file+"-other")
			}
		}
		if err != nil {
			t.Fatal(err)
		}
		if _, err := ApproveTransfers(grants, TransferOptions{ImportFrom: file, SourceID: id}); err == nil {
			t.Fatal(mode)
		}
	}
}
