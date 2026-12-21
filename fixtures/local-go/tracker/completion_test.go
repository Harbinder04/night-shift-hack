package tracker

import (
	"sync"
	"testing"
)

func TestAllJobsRecorded(t *testing.T) {
	var registry Registry
	var workers sync.WaitGroup
	start := make(chan struct{})
	for job := 1; job <= 32; job++ {
		workers.Add(1)
		go func(id int) {
			defer workers.Done()
			<-start
			for range 300 {
				registry.RecordCompletion(id)
			}
		}(job)
	}
	close(start)
	workers.Wait()
	for job := 1; job <= 32; job++ {
		if !registry.Completed(job) {
			t.Errorf("job %d was not recorded", job)
		}
	}
	if registry.Completed(0) {
		t.Error("job 0 was not submitted")
	}
}
