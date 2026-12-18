package counter

import (
	"sync"
	"testing"
)

func TestConcurrentIncrement(t *testing.T) {
	var counter Counter
	var workers sync.WaitGroup
	start := make(chan struct{})

	for range 2 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			<-start
			for range 1000 {
				counter.Increment()
			}
		}()
	}

	close(start)
	workers.Wait()
}
