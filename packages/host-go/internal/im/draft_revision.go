package im

// DraftCondition accepts both the explicit precondition and a revision
// echoed from the last read. Zero means that no draft exists.
type DraftCondition struct {
	Expected *int64 `json:"expected_revision,omitempty"`
	Revision *int64 `json:"revision,omitempty"`
}

func (c DraftCondition) Valid() bool {
	return (c.Expected == nil || *c.Expected >= 0) && (c.Revision == nil || *c.Revision >= 0) &&
		(c.Expected == nil || c.Revision == nil || *c.Expected == *c.Revision)
}

func (c DraftCondition) Matches(current int64) bool {
	return (c.Expected == nil || *c.Expected == current) && (c.Revision == nil || *c.Revision == current)
}

type DraftConflict struct {
	Code     string `json:"code"`
	Current  *Draft `json:"draft"`
	Revision int64  `json:"revision"`
}

func (c *DraftConflict) Error() string { return "draft revision conflict" }

func CheckDraft(c DraftCondition, current *Draft) error {
	var revision int64
	if current != nil {
		revision = current.Revision
	}
	if !c.Matches(revision) {
		return &DraftConflict{"DRAFT_CONFLICT", current, revision}
	}
	return nil
}
