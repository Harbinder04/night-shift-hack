package tracker

type Registry struct{ finished uint64 }

func (r *Registry) RecordCompletion(job int) {
	r.finished |= uint64(1) << job
}

func (r *Registry) Completed(job int) bool { return r.finished&(uint64(1)<<job) != 0 }
