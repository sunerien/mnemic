package tools

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func TestHintWindow(t *testing.T) {
	var w hintWindow
	refs := []memory.HintReference{{ID: "one", EvidenceID: "first"}}
	var wg sync.WaitGroup
	var sent atomic.Int32
	for range 20 {
		wg.Go(func() { sent.Add(int32(len(w.unseen("session", refs)))) })
	}
	wg.Wait()
	if sent.Load() != 1 {
		t.Fatal("concurrent duplicate", sent.Load())
	}
	for i := range 127 {
		w.unseen(fmt.Sprint(i), refs)
	}
	if len(w.unseen("session", refs)) != 0 {
		t.Fatal("early eviction")
	}
	w.unseen("another session", refs)
	if len(w.unseen("session", refs)) != 1 {
		t.Fatal("oldest entry retained")
	}
}
