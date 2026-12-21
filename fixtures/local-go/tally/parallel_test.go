package tally_test

import (
	"sync"
	"testing"

	"nightshift.example/tally"
)

func TestParallelAdd(t *testing.T) {
	var a tally.Accumulator
	var workers sync.WaitGroup
	start := make(chan struct{})
	for n := 1; n <= 4; n++ {
		workers.Add(1)
		go func(amount int) {
			defer workers.Done()
			<-start
			for range 400 {
				a.Add(amount)
			}
		}(n)
	}
	close(start)
	workers.Wait()
	if got := a.Total(); got != 4000 {
		t.Errorf("Total() = %d, want 4000", got)
	}
}
