package push

import (
	"context"
	"errors"
	"strings"
	"sync"
)

// WakeKind distinguishes generic message wake ("New activity") from VoIP call wake (B03).
type WakeKind string

const (
	WakeMessage WakeKind = "message"
	WakeCall    WakeKind = "call"

	defaultRecordingRingCap = 256
)

var (
	ErrUnsupportedPlatform = errors.New("unsupported push platform")
	ErrPushUnconfigured    = errors.New("push dispatcher not configured")
)

type WakeEvent struct {
	Platform string
	Kind     WakeKind
	Alert    string
}

type Dispatcher interface {
	SendWake(ctx context.Context, platform, token string, kind WakeKind) error
}

// GenericWakeAlert returns the fixed privacy-preserving alert text with zero PII or content.
func GenericWakeAlert(kind WakeKind) string {
	if kind == WakeCall {
		return "Incoming call"
	}
	return "New activity"
}

// NoopRecordingDispatcher is a test/dev helper with a bounded ring buffer so memory never grows unboundedly.
type NoopRecordingDispatcher struct {
	mu        sync.Mutex
	MaxEvents int
	Events    []WakeEvent
}

func (d *NoopRecordingDispatcher) SendWake(_ context.Context, platform, _ string, kind WakeKind) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	capLimit := d.MaxEvents
	if capLimit <= 0 {
		capLimit = defaultRecordingRingCap
	}
	ev := WakeEvent{
		Platform: platform,
		Kind:     kind,
		Alert:    GenericWakeAlert(kind),
	}
	if len(d.Events) >= capLimit {
		copy(d.Events, d.Events[len(d.Events)-capLimit+1:])
		d.Events[capLimit-1] = ev
		d.Events = d.Events[:capLimit]
		return nil
	}
	d.Events = append(d.Events, ev)
	return nil
}

func (d *NoopRecordingDispatcher) Snapshot() []WakeEvent {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]WakeEvent, len(d.Events))
	copy(out, d.Events)
	return out
}

// NoopSilentDispatcher accepts wake requests without allocating or retaining event history in memory.
type NoopSilentDispatcher struct{}

func (NoopSilentDispatcher) SendWake(context.Context, string, string, WakeKind) error {
	return nil
}

// ErrorDispatcher rejects sends when strict mode requires configured push credentials.
type ErrorDispatcher struct{}

func (ErrorDispatcher) SendWake(context.Context, string, string, WakeKind) error {
	return ErrPushUnconfigured
}

// MultiDispatcher routes generic wakes by platform without retaining event buffers.
type MultiDispatcher struct {
	Android Dispatcher
	IOS     Dispatcher
}

func (m *MultiDispatcher) SendWake(ctx context.Context, platform, token string, kind WakeKind) error {
	if strings.TrimSpace(token) == "" {
		return ErrPushUnconfigured
	}
	switch strings.ToLower(strings.TrimSpace(platform)) {
	case "fcm":
		if m.Android == nil {
			return ErrPushUnconfigured
		}
		return m.Android.SendWake(ctx, "fcm", token, kind)
	case "apns":
		if m.IOS == nil {
			return ErrPushUnconfigured
		}
		return m.IOS.SendWake(ctx, "apns", token, kind)
	default:
		return ErrUnsupportedPlatform
	}
}
