package legacy

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
)

const project = "01910000-1000-7000-8000-000000000001"

func fixture(t *testing.T) []byte {
	t.Helper()
	data, err := os.ReadFile("testdata/example.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestOriginalCodecFixture(t *testing.T) {
	raw := fixture(t)
	p, err := Decode(bytes.NewReader(raw), project)
	if err != nil || p.ProjectID != project || len(p.Records) != 3 || p.ExcludedObservations != 1 {
		t.Fatal(p, err)
	}
	b := p.Records[0]
	if b.Status != "active" || !b.Profile || len(b.Events) != 3 || b.Events[0].Value != "alpha" || !b.Events[1].JSON || !b.Events[2].Branch || b.Events[1].Source != "USER_EXPLICIT" || b.Events[1].ValidFrom.Day() != 4 || b.Events[0].RecordedTo.Day() != 4 || b.Current != b.Events[1].VersionID {
		t.Fatal(b)
	}
	if p.Records[1].Status != "deleted" || p.Records[2].Status != "retracted" || p.Records[2].Current != "" {
		t.Fatal(p)
	}
	data, _ := json.Marshal(p)
	for _, excluded := range []string{"foreign", "unlinked stale", "excluded audit", "excluded embedding", "excluded conversation"} {
		if bytes.Contains(data, []byte(excluded)) {
			t.Fatal(excluded)
		}
	}
	other, err := Decode(bytes.NewReader(raw), strings.TrimSuffix(project, "1")+"2")
	if err != nil || len(other.Records) != 1 || other.Records[0].Events[0].Value != "foreign" {
		t.Fatal(other, err)
	}
	for _, id := range []string{"", project + "0", strings.TrimSuffix(project, "1") + "9"} {
		if _, err := Decode(bytes.NewReader(raw), id); !errors.Is(err, ErrArchive) {
			t.Fatal(id, err)
		}
	}
}

func altered(t *testing.T, s, from, to string) string {
	t.Helper()
	changed := strings.Replace(s, from, to, 1)
	if changed == s {
		t.Fatal("fixture missing", from)
	}
	pos := strings.LastIndex(changed, "\n{") + 1
	var end map[string]any
	if err := json.Unmarshal([]byte(changed[pos:]), &end); err != nil {
		t.Fatal(err)
	}
	end["sha256"] = fmt.Sprintf("%x", sha256.Sum256([]byte(changed[:pos])))
	data, _ := json.Marshal(end)
	return changed[:pos] + string(data) + "\n"
}

func TestRejectInvalidArchive(t *testing.T) {
	raw := string(fixture(t))
	for _, test := range [][2]string{
		{`"manifest"`, `"other"`}, {`"schema_version":1`, `"schema_version":2`}, {`"schema_version":1`, `"schema_version":1,"schema_version":1`},
		{`"kind":"row"`, `"kind":"row","extra":0`},
		{`"record_count":25`, `"record_count":24`}, {`"observations":7`, `"observations":6`},
		{`000000000002\"`, `000000000001\"`},
		{`\"project_id\":\"01910000-1000-7000-8000-000000000001`, `\"project_id\":\"01910000-1000-7000-8000-000000000002`},
		{`\"evidence_id\":\"01910000-1000-7000-8000-000000000005`, `\"evidence_id\":\"01910000-1000-7000-8000-000000000006`},
		{`\"current_version_id\":\"01910000-1000-7000-8000-000000000031`, `\"current_version_id\":\"01910000-1000-7000-8000-000000000036`},
		{`\"source_observation_id\":\"01910000-1000-7000-8000-000000000010`, `\"source_observation_id\":\"01910000-1000-7000-8000-000000000016`},
		{`\"supersedes_version_id\":\"01910000-1000-7000-8000-000000000030`, `\"supersedes_version_id\":\"01910000-1000-7000-8000-000000000031`},
		{`\"authority\":60`, `\"authority\":70`}, {`\"status\":\"active\"`, `\"status\":\"unknown\"`},
		{`\"status\":\"active\"`, `\"status\":\"deleted\",\"status\":\"active\"`},
		{`\"valid_to\":\"2024-01-04`, `\"valid_to\":\"2000-01-04`},
		{`\"recorded_to\":\"2024-01-04`, `\"recorded_to\":\"2023-01-04`},
		{`\"subject\":\"Atlas\"`, `\"subject\":\"Impostor\"`},
		{"alpha", "altered"}, {"USER_EXPLICIT", "UNKNOWN"},
	} {
		s := altered(t, raw, test[0], test[1])
		if _, err := Decode(strings.NewReader(s), project); !errors.Is(err, ErrArchive) {
			t.Errorf("%v accepted: %v", test, err)
		}
	}
	for _, s := range []string{"", raw[:len(raw)-1], strings.Replace(raw, "\n", "\r\n", 1), strings.Replace(raw, "alpha", "corrupt", 1), raw + "\n", raw + "\x80\n", strings.Repeat("a", 1<<20+1) + "\n", strings.Repeat("{}\n", 10003), strings.Repeat("a", 16<<20+1)} {
		if _, err := Decode(strings.NewReader(s), project); !errors.Is(err, ErrArchive) {
			t.Fatal(len(s), err)
		}
	}
}
