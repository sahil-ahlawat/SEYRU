package metrics

import "sync/atomic"

// AggregateMetrics tracks server health without route or device ID labels (B03).
type AggregateMetrics struct {
	ActiveStreams      atomic.Int64
	EnvelopesAccepted  atomic.Int64
	EnvelopesDelivered atomic.Int64
	EnvelopesDeduped   atomic.Int64
	TurnIssued         atomic.Int64
	ErrorsTotal        atomic.Int64
}

type Snapshot struct {
	ActiveStreams      int64 `json:"activeStreams"`
	EnvelopesAccepted  int64 `json:"envelopesAccepted"`
	EnvelopesDelivered int64 `json:"envelopesDelivered"`
	EnvelopesDeduped   int64 `json:"envelopesDeduped"`
	TurnIssued         int64 `json:"turnIssued"`
	ErrorsTotal        int64 `json:"errorsTotal"`
}

func (m *AggregateMetrics) Snapshot() Snapshot {
	return Snapshot{
		ActiveStreams:      m.ActiveStreams.Load(),
		EnvelopesAccepted:  m.EnvelopesAccepted.Load(),
		EnvelopesDelivered: m.EnvelopesDelivered.Load(),
		EnvelopesDeduped:   m.EnvelopesDeduped.Load(),
		TurnIssued:         m.TurnIssued.Load(),
		ErrorsTotal:        m.ErrorsTotal.Load(),
	}
}
