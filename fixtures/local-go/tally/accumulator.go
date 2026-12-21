package tally

type Accumulator struct{ total int }

func (a *Accumulator) Add(n int) { a.total += n }

func (a *Accumulator) Total() int { return a.total }
