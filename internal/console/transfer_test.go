package console

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

const backupAction = `{"action":"backup"}`
const importAction = `{"action":"import"}`
const legacySource = "01910000-1000-7000-8000-000000000001"

func TestTransferActionsRequireSeparateAuthority(t *testing.T) {
	s := newSessionTest(t)
	s.create(0)
	for _, body := range []string{backupAction, importAction} {
		s.post("preview", body, 403)
		w := httptest.NewRecorder()
		viewer(nil, s.home, testHost, "secret").ServeHTTP(w, s.request("POST", "manage/preview", body))
		if w.Code != 403 {
			t.Fatal("viewer authorized transfer")
		}
	}
}

func transferFixture(t *testing.T) (*sessionTest, string, string) {
	t.Helper()
	s := newSessionTest(t)
	base := filepath.Dir(s.home)
	input, target := filepath.Join(base, "source.jsonl"), filepath.Join(base, "new snapshot")
	b, err := os.ReadFile("../legacy/testdata/example.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(input, b, 0600); err != nil {
		t.Fatal(err)
	}
	if err = s.m.authorizeTransfers(workspace.TransferOptions{BackupTo: target, ImportFrom: input, SourceID: legacySource}); err != nil {
		t.Fatal(err)
	}
	return s, input, target
}

func TestSnapshotRehearsalInIndependentDirectory(t *testing.T) {
	s, _, target := transferFixture(t)
	ctx := t.Context()
	id := s.seed(0, "private value")
	card := s.card(id, "active")
	s.refresh(s.post("confirm", s.preview(actionBody(card, "edit", "second version")), 200))
	db, err := workspace.Open(s.home, s.roots[0], false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Retain(ctx, "proposed", "topic", true); err != nil {
		t.Fatal(err)
	}
	versions, err := db.History(ctx, card.ID)
	if err != nil || len(versions) != 2 {
		t.Fatal(err)
	}
	pending, err := db.Pending(ctx, memory.Filter{Limit: 10})
	if err != nil || len(pending) != 1 {
		t.Fatal(err)
	}
	s.post("preview", `{"action":"backup","to":"/other"}`, 400)
	pre := s.post("preview", backupAction, 200)
	file := "project-" + db.Name + ".db"
	if !strings.Contains(pre, target) || !strings.Contains(pre, file) || !strings.Contains(pre, id) || strings.Contains(pre, "private value") {
		t.Fatal("missing or unsafe preview")
	}
	ticket := s.preview(backupAction)
	s.post("cancel", ticket, 200)
	s.post("confirm", ticket, 409)
	if _, err = os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("preview created destination")
	}
	ticket = s.preview(backupAction)
	body := s.post("confirm", ticket, 200)
	s.refresh(body)
	var receipt struct {
		Transfer struct {
			Snapshot memory.Snapshot
			Verified bool
		}
	}
	if json.Unmarshal([]byte(body), &receipt) != nil || !receipt.Transfer.Verified || receipt.Transfer.Snapshot.ProjectID != id || receipt.Transfer.Snapshot.Bytes == 0 || !memory.ValidID(receipt.Transfer.Snapshot.ID) || strings.Contains(body, "private value") {
		t.Fatal("missing verification receipt")
	}
	s.post("confirm", ticket, 409)
	s.post("preview", backupAction, 409)
	if strings.Contains(s.get("projects", 200), receipt.Transfer.Snapshot.ID) {
		t.Fatal("receipt exposed on subsequent read")
	}
	if _, err = db.SetDeleted(ctx, card.ID, true, true); err != nil {
		t.Fatal(err)
	}
	restored, err := memory.Open(target, db.Name, false)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	history, err := restored.History(ctx, card.ID)
	if err != nil || restored.ID != id || !reflect.DeepEqual(versions, history) {
		t.Fatal("version or evidence mismatch", err)
	}
	queue, err := restored.Pending(ctx, memory.Filter{Limit: 10})
	if err != nil || !reflect.DeepEqual(pending, queue) {
		t.Fatal("proposal mismatch", err)
	}
}

func TestTransferImportBoundAndNeverOverwrites(t *testing.T) {
	s, _, _ := transferFixture(t)
	s.seed(1, "must survive")
	s.post("preview", importAction, 409)
	id := s.create(0)
	s.post("preview", `{"action":"import","source":"another"}`, 400)
	pre := s.post("preview", importAction, 200)
	for _, v := range []string{id, legacySource, `"versions":4`, `"committed":false`, "source.jsonl"} {
		if !strings.Contains(pre, v) {
			t.Fatal("preview missing", v)
		}
	}
	if strings.Contains(pre, "SQLite") {
		t.Fatal("archive leaked")
	}
	ticket := s.preview(importAction)
	s.post("cancel", ticket, 200)
	s.post("confirm", ticket, 409)
	ticket = s.preview(importAction)
	s.selectSlot(1)
	s.post("confirm", ticket, 409)
	s.selectSlot(0)
	if raw := s.get("projects/"+id+"/active", 200); raw != "[]\n" && raw != "null\n" {
		t.Fatal("preview published records")
	}
	ticket = s.preview(importAction)
	res := s.post("confirm", ticket, 200)
	if !strings.Contains(res, `"committed":true`) || strings.Contains(res, "SQLite") {
		t.Fatal("wrong receipt")
	}
	s.refresh(res)
	s.post("confirm", ticket, 409)
	s.post("preview", importAction, 409)
	if !strings.Contains(s.get("projects/"+id+"/active", 200), "SQLite") {
		t.Fatal("missing import")
	}
}

func TestTransferRevalidatesSourceAndDestination(t *testing.T) {
	for _, change := range []string{"same-length edit", "replace file", "oversized", "occupied", "new destination", "swap parent"} {
		t.Run(change, func(t *testing.T) {
			s, in, target := transferFixture(t)
			id := s.create(0)
			action := importAction
			if change == "new destination" || change == "swap parent" {
				action = backupAction
			}
			ticket := s.preview(action)
			check := func(err error) {
				if err != nil {
					t.Fatal(err)
				}
			}
			switch change {
			case "replace file":
				data, err := os.ReadFile(in)
				check(err)
				check(os.Rename(in, in+".prev"))
				check(os.WriteFile(in, data, 0600))
			case "same-length edit":
				st, err := os.Stat(in)
				check(err)
				data, err := os.ReadFile(in)
				check(err)
				// Still valid JSONL with the same export ID, counts and payload.
				check(os.WriteFile(in, bytes.Replace(data, []byte(`"kind":"end","record_count":25`), []byte(`"record_count":25,"kind":"end"`), 1), 0600))
				check(os.Chtimes(in, st.ModTime(), st.ModTime()))
			case "oversized":
				check(os.Truncate(in, 16<<20+1))
			case "occupied":
				db, err := workspace.Open(s.home, s.roots[0], false)
				check(err)
				_, err = db.Retain(t.Context(), "new write", "live", true)
				check(err)
				check(db.Close())
			case "new destination":
				check(os.Mkdir(target, 0700))
			case "swap parent":
				replacement := filepath.Join(filepath.Dir(s.home), "dest")
				check(os.Mkdir(replacement, 0700))
				target = filepath.Join(replacement, "snapshot")
				check(s.m.authorizeTransfers(workspace.TransferOptions{BackupTo: target}))
				ticket = s.preview(action)
				check(os.Rename(replacement, replacement+"-old"))
				check(os.Mkdir(replacement, 0700))
			}
			s.post("confirm", ticket, 409)
			s.post("confirm", ticket, 409)
			current := s.get("projects/"+id+"/active", 200)
			if strings.Contains(current, "SQLite") || change == "occupied" && !strings.Contains(current, "new write") {
				t.Fatal("unexpected mutation")
			}
			if action == backupAction {
				files, err := os.ReadDir(target)
				if !os.IsNotExist(err) && (err != nil || len(files) != 0) {
					t.Fatal("published file")
				}
			}
		})
	}
}

func TestTransferRejectsInvalidArchive(t *testing.T) {
	s, in, _ := transferFixture(t)
	if err := os.WriteFile(in, []byte("private invalid data"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.m.authorizeTransfers(workspace.TransferOptions{ImportFrom: in, SourceID: legacySource}); err != nil {
		t.Fatal(err)
	}
	s.create(0)
	s.post("preview", importAction, 422)
	s.post("confirm", `{"ticket":"never-issued"}`, 409)
}
