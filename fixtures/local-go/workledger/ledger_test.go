package workledger

import (
	"sync"
	"sync/atomic"
	"testing"
)

func TestConcurrentCompletion(t *testing.T) {
	const jobs = 128
	var ledger Ledger
	var added atomic.Int64
	var workers sync.WaitGroup
	start := make(chan struct{})
	for worker := 0; worker < 12; worker++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-start
			last := 0
			for i := range jobs {
				if ledger.Complete((worker + i) % jobs) {
					added.Add(1)
				}
				count := ledger.Count()
				if count < last || count > jobs {
					t.Errorf("count moved from %d to %d; expected monotonic count <= %d", last, count, jobs)
					return
				}
				last = count
			}
		}()
	}
	close(start)
	workers.Wait()
	if got := added.Load(); got != jobs {
		t.Errorf("recorded %d successful completions, want %d", got, jobs)
	}
	if got := ledger.Count(); got != jobs {
		t.Errorf("Count() = %d, want %d", got, jobs)
	}
}
