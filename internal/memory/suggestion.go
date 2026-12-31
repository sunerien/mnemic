package memory

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/google/uuid"
	"golang.org/x/text/unicode/norm"
)

type Suggestion struct {
	Action    string            `json:"action"`
	Text      string            `json:"text,omitempty"`
	Key       string            `json:"key,omitempty"`
	Source    string            `json:"source,omitempty"`
	EventID   string            `json:"event_id,omitempty"`
	PreviewID string            `json:"preview_id,omitempty"`
	Current   *SuggestionAnchor `json:"current,omitempty"`
}

type SuggestionAnchor struct {
	Text       string `json:"text"`
	EvidenceID string `json:"evidence_id"`
	Revision   int    `json:"revision"`
}

// Accept a small, explicit grammar. Do not summarize a conversation, infer
// intent from arbitrary prose, or treat containment as evidence of agreement.
var (
	tentative         = regexp.MustCompile(`(?i)\b(who|what|which|where|when|why|how|can|could|does|did|is it|are we|may|might|maybe|perhaps|probably|possibly|plan|planning|planned|will|would|should|consider|considering|propose|tentative|temporar\w*|currently|today|yesterday|tomorrow|for a test|exit code|for now|if|try|trying|test output|failed|error|or|and|unless|vs|versus|then|either|but)\b|可能|打算|考虑|计划|暂时|临时|也许|是否|什么|怎么|为何|哪里|哪个|吗|建议|试试|或者|如果|日志|报错`)
	sensitiveDecision = regexp.MustCompile(`(?i)\b(password|passphrase|passwd|pwd|secret|credential|credentials|token|bearer|api[-_ ]?key|private[-_ ]?key)\b|密钥|令牌|密码|[[:alnum:]_/-]{40,}`)
	decisionForms     = []*regexp.Regexp{
		regexp.MustCompile(`(?i)^we (?:switched|moved|migrated) (.+?) (?:from .+? )?to .+$`),
		regexp.MustCompile(`(?i)^(?:we (?:now |no longer |do not |decided to )?(?:use|prefer|chose|adopted)|use) .+? for (.+)$`),
		regexp.MustCompile(`(?i)^(.+?) (?:now |no longer )?(?:uses|does not use|switched to|moved to|runs on|must use) .+$`),
		regexp.MustCompile(`^(?:我们(?:的)?)?(.+?)(?:现在|已经|统一|不再)?(?:改用|使用|采用|切换到|迁移到)\s*.+$`),
	}
	decisionWords = regexp.MustCompile(`^[\pL\pN_+./# -]+$`)
	correction    = regexp.MustCompile(`(?i)^(?:correction|更正)[:：]\s*`)
)

func proposedKey(text string) string {
	sentence := correction.ReplaceAllString(strings.TrimSuffix(strings.TrimSuffix(text, "。"), "."), "")
	if tentative.MatchString(sentence) || !decisionWords.MatchString(sentence) || strings.Contains(sentence, ". ") {
		return ""
	}
	for _, form := range decisionForms {
		if m := form.FindStringSubmatch(sentence); m != nil {
			return strings.ToLower(strings.TrimSpace(m[1]))
		}
	}
	return ""
}

func suggestionCandidate(text, key, event string) (Candidate, error) {
	if !validText(text, 512) || key != "" && !validText(key, 128) || event != "" && !ValidID(event) {
		return Candidate{}, ErrInvalid
	}
	text = strings.TrimSpace(text)
	derived := proposedKey(text)
	if derived == "" || !validText(derived, 128) {
		return Candidate{}, nil
	}
	if key == "" {
		key = derived
	}
	key = strings.ToLower(strings.TrimSpace(key))
	check := norm.NFKC.String(key + " " + text)
	if !decisionWords.MatchString(key) || secret.MatchString(check) || sensitiveDecision.MatchString(check) {
		return Candidate{}, nil
	}
	c := explicitFact(text, key)
	c.EventID = event
	return c, nil
}

// Suggest leaves no draft, evidence, receipt or audit row behind. The client
// carries the comparison token; it never substitutes for per-write approval.
func (s *Store) Suggest(ctx context.Context, text, key, event string) (Suggestion, error) {
	return s.suggest(ctx, text, key, event, "")
}

func (s *Store) PreviewDraft(ctx context.Context, text, key, event, epoch string) (Suggestion, error) {
	if !ValidID(epoch) {
		return Suggestion{}, ErrInvalid
	}
	return s.suggest(ctx, text, key, event, epoch)
}

func (s *Store) suggest(ctx context.Context, text, key, event, epoch string) (Suggestion, error) {
	c, err := suggestionCandidate(text, key, event)
	if err != nil {
		return Suggestion{}, err
	}
	if c.Key == "" {
		return Suggestion{Action: "skip"}, nil
	}
	if c.EventID == "" {
		c.EventID = uuid.NewString()
	}
	var out Suggestion
	err = s.transaction(ctx, func(tx *sql.Tx) error {
		p, _, err := s.preview(tx, &c, epoch)
		out = p
		return err
	})
	return out, err
}

func (s *Store) preview(tx *sql.Tx, c *Candidate, epoch string) (Suggestion, *Receipt, error) {
	source := "USER_EXPLICIT"
	if epoch != "" {
		if proposedKey(c.Value) != c.Key {
			return Suggestion{}, nil, ErrInvalid
		}
		// Assign conservative trust and never accept the caller's intent or scores.
		// Keep the confidence below the consolidation threshold on older readers too.
		source = "AGENT_INFERENCE"
		c.reviewOnly = true
		c.Kind, c.Importance, c.Confidence = "decision", .5, .3
	}
	hash, saved, err := s.eventReceipt(tx, *c, source, !c.reviewOnly)
	if err != nil {
		return Suggestion{}, nil, err
	}
	if saved != nil {
		return Suggestion{Action: "duplicate", EventID: c.EventID}, saved, nil
	}
	p := Suggestion{Action: "new", Key: c.Key, Text: c.Value, EventID: c.EventID, Source: source}
	var current SuggestionAnchor
	var status string
	var structured bool
	err = tx.QueryRow(`SELECT r.body,r.evidence_id,r.revision,r.status,coalesce(m.is_json,0)
 FROM current_memory r LEFT JOIN evidence_meta m ON m.id=r.evidence_id WHERE r.topic=?`, c.Key).Scan(&current.Text, &current.EvidenceID, &current.Revision, &status, &structured)
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return Suggestion{}, nil, err
	case status == "deleted":
		return Suggestion{}, nil, ErrDeleted
	case status != "active":
		return Suggestion{}, nil, ErrConflict
	case !structured && current.Text == c.Value:
		p.Action = "corroborate"
	default:
		p.Action = "conflict"
		p.Current = &current
	}
	fields := []any{s.ID, hash, p.Action, current}
	if c.reviewOnly {
		var exists bool
		err = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM proposals WHERE topic=? AND body=?
 UNION ALL SELECT 1 FROM pending p JOIN evidence e ON p.id=e.id JOIN records r ON r.id=p.record_id
 WHERE p.state='pending' AND r.topic=? AND e.body=? AND r.revision=p.base_revision)`, c.Key, c.Value, c.Key, c.Value).Scan(&exists)
		if err != nil {
			return Suggestion{}, nil, err
		}
		if exists {
			return Suggestion{Action: "duplicate", EventID: c.EventID}, nil, nil
		}
		fields = append(fields, epoch)
	}
	payload, err := json.Marshal(fields)
	if err != nil {
		return Suggestion{}, nil, err
	}
	digest := sha256.Sum256(payload)
	p.PreviewID = hex.EncodeToString(digest[:])
	return p, nil, nil
}

func (s *Store) ApplySuggestion(ctx context.Context, p Suggestion, confirm bool) (Receipt, error) {
	if !confirm {
		return Receipt{}, s.Deny(ctx, "retain")
	}
	return s.applyPreview(ctx, p, "")
}

// QueueDraft is only called while the operator's draft grant is locked.
func (s *Store) QueueDraft(ctx context.Context, p Suggestion, epoch string) (Receipt, error) {
	if !ValidID(epoch) {
		return Receipt{}, ErrInvalid
	}
	return s.applyPreview(ctx, p, epoch)
}

func (s *Store) applyPreview(ctx context.Context, p Suggestion, epoch string) (Receipt, error) {
	if p.EventID == "" || len(p.PreviewID) != 64 || p.Key == "" {
		return Receipt{}, ErrInvalid
	}
	c, err := suggestionCandidate(p.Text, p.Key, p.EventID)
	if err != nil || c.Key == "" {
		return Receipt{}, ErrInvalid
	}
	var out Receipt
	err = s.transaction(ctx, func(tx *sql.Tx) error {
		live, saved, err := s.preview(tx, &c, epoch)
		if err != nil {
			return err
		}
		if saved != nil {
			out = *saved
			return nil
		}
		if live.PreviewID != p.PreviewID || c.reviewOnly && live.Action == "corroborate" {
			return ErrConflict
		}
		out, err = s.deliver(tx, c, live.Source, !c.reviewOnly)
		return err
	})
	if err != nil {
		return Receipt{}, err
	}
	return out, nil
}
