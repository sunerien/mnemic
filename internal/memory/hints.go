package memory

import (
	"context"
	"strings"
	"unicode/utf8"
)

// HintReference deliberately excludes all project-authored text.
type HintReference struct{ ID, EvidenceID string }

// HintReferences uses the ordinary FTS tokenizer, but avoids matching on
// question scaffolding alone. Never invoke a model or persist the query.
func (s *Store) HintReferences(ctx context.Context, prompt string) ([]HintReference, error) {
	query := []rune(strings.TrimSpace(prompt))
	query = query[:min(len(query), 1000)]
	var terms []string
	for _, term := range tokens(string(query), false) {
		if utf8.RuneCountInString(term) < 2 {
			continue
		}
		switch term {
		case "an", "and", "are", "as", "at", "be", "by", "can", "choose", "chose", "chosen", "decide", "decided",
			"did", "do", "does", "for", "from", "how", "in", "is", "it", "me", "my", "of", "on", "or", "our",
			"please", "project", "should", "that", "the", "this", "to",
			"use", "we", "what", "when", "where", "which", "why", "with", "you",
			"我们", "这个", "个项", "项目", "目的", "怎么", "什么", "如何", "哪个", "使用", "的是", "是否", "可以", "一下", "请问":
			continue
		}
		terms = append(terms, term)
	}
	if len(terms) == 0 {
		return nil, nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT m.id,m.evidence_id FROM current_memory m
 JOIN search ON search.record_id=m.id WHERE m.status='active' AND search MATCH ?
 ORDER BY rank,m.id LIMIT 3`, keywordExpression(terms))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var refs []HintReference
	for rows.Next() {
		var ref HintReference
		if err := rows.Scan(&ref.ID, &ref.EvidenceID); err != nil {
			return nil, err
		}
		if !ValidID(ref.ID) || !ValidID(ref.EvidenceID) {
			return nil, ErrUnsafe
		}
		refs = append(refs, ref)
	}
	return refs, rows.Err()
}
