package review

import (
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"html"
	"io"
	"strings"
)

//go:embed review.html
var page string

//go:embed review.js
var script string

// Embed escaped, inert data separately from the only permitted script.
// This page works from disk with no server and does not persist votes.
func (s Sheet) HTML(w io.Writer) error {
	b, err := json.Marshal(s)
	if err != nil {
		return err
	}
	sum := sha256.Sum256([]byte(script))
	result := strings.NewReplacer("HASH", base64.StdEncoding.EncodeToString(sum[:]), "SCRIPT", script, "WORKSHEET", html.EscapeString(string(b))).Replace(page)
	_, err = io.WriteString(w, result)
	return err
}
