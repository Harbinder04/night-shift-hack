package stats

import (
	"sync"
	"testing"
)

func TestParallelObservations(t *testing.T) {
	var window Window
	var writers sync.WaitGroup
	start := make(chan struct{})
	for value := 1; value <= 4; value++ {
		writers.Add(1)
		go func(sample int) {
			defer writers.Done()
			<-start
			for range 250 {
				window.Observe(sample)
			}
		}(value)
	}
	close(start)
	writers.Wait()
	if count, sum := window.Summary(); count != 1000 || sum != 2500 {
		t.Errorf("Summary() = (%d, %d), want (1000, 2500)", count, sum)
	}
}
