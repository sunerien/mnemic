package resolution

import (
	"encoding/json"
	"errors"
	"math/big"
	"reflect"
	"strconv"
	"strings"
	"unicode/utf8"
)

var errValue = errors.New("invalid memory value")

// ReadJSON normalizes strings for comparison only. Reject collisions rather
// than silently using the last occurrence of a key. Check every decoded field
// and value, including escaped characters, before admitting an observation.
func ReadJSON(text string, check func(string, bool) error) (any, error) {
	if len(text) > 32768 || !utf8.ValidString(text) || !json.Valid([]byte(text)) {
		return nil, errValue
	}
	d := json.NewDecoder(strings.NewReader(text))
	d.UseNumber()
	normalize := func(s string, key bool) (string, error) {
		if strings.ContainsRune(s, utf8.RuneError) {
			return "", errValue
		}
		if check != nil {
			if err := check(s, key); err != nil {
				return "", err
			}
		}
		return strings.ToLower(strings.TrimSpace(s)), nil
	}
	nodes := 0
	var decode func(int) (any, error)
	decode = func(depth int) (any, error) {
		nodes++
		if depth > 32 || nodes > 4096 {
			return nil, errValue
		}
		v, err := d.Token()
		if err != nil {
			return nil, errValue
		}
		switch x := v.(type) {
		case string:
			return normalize(x, false)
		case json.Number:
			// Preserve large integer equality without allowing exponential allocations.
			raw := x.String()
			if len(raw) > 256 {
				return nil, errValue
			}
			if i := strings.IndexAny(raw, "eE"); i >= 0 {
				n, e := strconv.Atoi(raw[i+1:])
				if e != nil || n < -1024 || n > 1024 {
					return nil, errValue
				}
			}
			n, ok := new(big.Rat).SetString(raw)
			if !ok {
				return nil, errValue
			}
			digits, _ := n.FloatPrec()
			return json.Number(n.FloatString(digits)), nil
		case json.Delim:
			if x == '{' {
				out := map[string]any{}
				for d.More() {
					token, err := d.Token()
					key, ok := token.(string)
					if err != nil || !ok {
						return nil, errValue
					}
					key, err = normalize(key, true)
					if err != nil {
						return nil, err
					}
					if _, ok = out[key]; ok {
						return nil, errValue
					}
					val, err := decode(depth + 1)
					if err != nil {
						return nil, err
					}
					out[key] = val
				}
				_, err = d.Token()
				return out, err
			}
			if x != '[' {
				return nil, errValue
			}
			items := []any{}
			for d.More() {
				item, err := decode(depth + 1)
				if err != nil {
					return nil, err
				}
				items = append(items, item)
			}
			_, err = d.Token()
			return items, err
		default:
			return v, nil
		}
	}
	return decode(0)
}

func compared(e Event) (any, error) {
	if e.JSON {
		return ReadJSON(e.Value, nil)
	}
	return strings.ToLower(strings.TrimSpace(e.Value)), nil
}

// The legacy relation compares object properties and array members as whole
// normalized values. It never merges conflicting subtrees.
func contains(a, b any) bool {
	switch x := a.(type) {
	case string:
		y, ok := b.(string)
		return ok && strings.Contains(x, y)
	case map[string]any:
		y, ok := b.(map[string]any)
		if !ok {
			return false
		}
		for k, val := range y {
			got, exists := x[k]
			if !exists || !reflect.DeepEqual(got, val) {
				return false
			}
		}
		return true
	case []any:
		y, ok := b.([]any)
		if !ok {
			return false
		}
		members := make(map[string]struct{}, len(x))
		for _, item := range x {
			members[identity(item)] = struct{}{}
		}
		for _, item := range y {
			if _, ok := members[identity(item)]; !ok {
				return false
			}
		}
		return true
	default:
		return false
	}
}
func identity(x any) string {
	// JSON encoding sorts object keys. The normalized numbers are represented
	// by a distinct type so that strings and numbers cannot compare equal.
	b, _ := json.Marshal(x)
	return string(b)
}
