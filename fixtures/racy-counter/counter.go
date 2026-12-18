package counter

type Counter struct {
	value int
}

func (c *Counter) Increment() {
	// Intentionally unsynchronized: this is the Night Shift race fixture.
	c.value++
}
