package push

import (
	"context"
	"sync"
)

// WakeKind distinguishes generic message wake ("New activity") from VoIP call wake (B03).
type WakeKind string

const (
	WakeMessage WakeKind = "message"
	WakeCall    WakeKind = "call"
)

type WakeEvent struct {
	Platform string
	Kind     WakeKind
	Alert    string
}

type Dispatcher interface {
	SendWake(ctx context.Context, platform, token string, kind WakeKind) error
}

// NoopRecordingDispatcher enforces generic "New activity" payloads with zero contact names or message plaintext.
type NoopRecordingDispatcher struct {
	mu     sync.Mutex
	Events []WakeEvent
}

func (d *NoopRecordingDispatcher) SendWake(_ context.Context, platform, _ string, kind WakeKind) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	alert := "New activity"
	if kind == WakeCall {
		alert = "Incoming call"
	}
	d.Events = append(d.Events, WakeEvent{
		Platform: platform,
		Kind:     kind,
		Alert:    alert,
	})
	return nil
}

func (d *NoopRecordingDispatcher) Snapshot() []WakeEvent {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]WakeEvent, len(d.Events))
	copy(out, d.Events)
	return out
}
