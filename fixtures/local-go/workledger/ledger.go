package workledger

import "sync"

// Ledger records completed work. Its zero value is ready to use; don't copy it after use.
type Ledger struct {
	mu   sync.RWMutex
	seen map[int]struct{}
}

// Complete records id once and reports whether it was newly added.
func (l *Ledger) Complete(id int) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, exists := l.seen[id]; exists {
		return false
	}
	if l.seen == nil {
		l.seen = make(map[int]struct{})
	}
	l.seen[id] = struct{}{}
	return true
}

func (l *Ledger) Count() int {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return len(l.seen)
}
