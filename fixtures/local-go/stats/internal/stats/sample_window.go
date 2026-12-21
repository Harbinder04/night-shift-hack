package stats

type Window struct{ count, sum int }

func (w *Window) Observe(value int) {
	w.count++
	w.sum += value
}

func (w *Window) Summary() (count, sum int) { return w.count, w.sum }
