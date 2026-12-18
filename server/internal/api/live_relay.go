package api

import (
	"context"
	"crypto/subtle"
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sahil-ahlawat/SEYRU/server/internal/push"
	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
)

const (
	defaultLiveAckTimeout   = 3 * time.Second
	defaultMaxPendingLive   = 8192
	defaultMaxPendingBytes  = 64 * 1024 * 1024
	defaultLiveDedupMax     = 16384
	defaultLiveDedupTTL     = 60 * time.Second
)

type liveKey struct {
	routeID    string
	deliveryID string
}

type liveDedupEntry struct {
	sha256     [32]byte
	expiresAtN int64
}

type pendingLiveDelivery struct {
	routeID       string
	deliveryID    string
	payload       []byte
	sha256        [32]byte
	createdAtUTC  string
	expiresAtUTC  string
	deadline      time.Time
	wakeKind      string
	persistOnFail bool
}

type liveRelayStats struct {
	PendingCount      int    `json:"pending_count"`
	PendingBytes      int64  `json:"pending_bytes"`
	OnlineAttempted   uint64 `json:"online_attempted"`
	OnlineAcked       uint64 `json:"online_acked"`
	FallbackPersisted uint64 `json:"fallback_persisted"`
	DedupHits         uint64 `json:"dedup_hits"`
	DroppedLiveOnly   uint64 `json:"dropped_live_only"`
}

// liveRelayLedger coordinates online-first memory delivery across all privacy modes.
// Pending messages stay exclusively in RAM until either authenticated recipient ACK
// arrives (zero SQLite writes, zero push notifications) or fallback deadline/disconnect triggers.
type liveRelayLedger struct {
	srv        *Server
	ackTimeout time.Duration
	maxCount   int
	maxBytes   int64
	maxDedup   int

	mu           sync.Mutex
	pending      map[liveKey]*pendingLiveDelivery
	byRoute      map[string]map[string]*pendingLiveDelivery
	inFallback   map[liveKey]chan struct{}
	dedup        map[liveKey]liveDedupEntry
	dedupOrder   []liveKey
	totalBytes   int64
	sweepRunning bool
	closed       bool
	stopCh       chan struct{}
	wg           sync.WaitGroup

	onlineAttempted   atomic.Uint64
	onlineAcked       atomic.Uint64
	fallbackPersisted atomic.Uint64
	dedupHits         atomic.Uint64
	droppedLiveOnly   atomic.Uint64
}

func newLiveRelayLedger(srv *Server, ackTimeout time.Duration, maxCount int, maxBytes int64) *liveRelayLedger {
	if ackTimeout <= 0 {
		ackTimeout = defaultLiveAckTimeout
	}
	if maxCount <= 0 {
		maxCount = defaultMaxPendingLive
	}
	if maxBytes <= 0 {
		maxBytes = defaultMaxPendingBytes
	}
	return &liveRelayLedger{
		srv:        srv,
		ackTimeout: ackTimeout,
		maxCount:   maxCount,
		maxBytes:   maxBytes,
		maxDedup:   defaultLiveDedupMax,
		pending:    make(map[liveKey]*pendingLiveDelivery, 128),
		byRoute:    make(map[string]map[string]*pendingLiveDelivery, 128),
		inFallback: make(map[liveKey]chan struct{}),
		dedup:      make(map[liveKey]liveDedupEntry, 256),
		stopCh:     make(chan struct{}),
	}
}

func (l *liveRelayLedger) stats() liveRelayStats {
	l.mu.Lock()
	cnt := len(l.pending)
	bts := l.totalBytes
	l.mu.Unlock()
	return liveRelayStats{
		PendingCount:      cnt,
		PendingBytes:      bts,
		OnlineAttempted:   l.onlineAttempted.Load(),
		OnlineAcked:       l.onlineAcked.Load(),
		FallbackPersisted: l.fallbackPersisted.Load(),
		DedupHits:         l.dedupHits.Load(),
		DroppedLiveOnly:   l.droppedLiveOnly.Load(),
	}
}

func (l *liveRelayLedger) checkDupLocked(k liveKey, sha [32]byte, now time.Time) (dup bool, err error) {
	if ent, ok := l.pending[k]; ok {
		if subtle.ConstantTimeCompare(ent.sha256[:], sha[:]) == 1 {
			return true, nil
		}
		return false, store.ErrPayloadMismatch
	}
	if dent, ok := l.dedup[k]; ok {
		if now.UnixNano() < dent.expiresAtN {
			if subtle.ConstantTimeCompare(dent.sha256[:], sha[:]) == 1 {
				return true, nil
			}
			return false, store.ErrPayloadMismatch
		}
		delete(l.dedup, k)
	}
	return false, nil
}

func (l *liveRelayLedger) recordDedupLocked(k liveKey, sha [32]byte, exp time.Time) {
	if _, existed := l.dedup[k]; !existed {
		for len(l.dedup) >= l.maxDedup && len(l.dedupOrder) > 0 {
			oldest := l.dedupOrder[0]
			l.dedupOrder = l.dedupOrder[1:]
			delete(l.dedup, oldest)
		}
		l.dedupOrder = append(l.dedupOrder, k)
		if len(l.dedupOrder) > l.maxDedup*2 {
			compact := make([]liveKey, 0, len(l.dedup))
			for _, key := range l.dedupOrder {
				if _, ok := l.dedup[key]; ok {
					compact = append(compact, key)
				}
			}
			l.dedupOrder = compact
		}
	}
	l.dedup[k] = liveDedupEntry{
		sha256:     sha,
		expiresAtN: exp.UnixNano(),
	}
}

// TryStage registers an online delivery awaiting ACK strictly in RAM.
func (l *liveRelayLedger) TryStage(
	routeID string,
	deliveryID string,
	payload []byte,
	sha [32]byte,
	now time.Time,
	ttl time.Duration,
	wakeKind string,
	persistOnFail bool,
) (staged bool, deduped bool, full bool, err error) {
	k := liveKey{routeID: routeID, deliveryID: deliveryID}
	msgBytes := int64(len(payload))

	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return false, false, false, nil
	}
	if dup, dErr := l.checkDupLocked(k, sha, now); dErr != nil {
		return false, false, false, dErr
	} else if dup {
		l.dedupHits.Add(1)
		return false, true, false, nil
	}
	if _, migrating := l.inFallback[k]; migrating {
		return false, true, false, nil
	}
	if len(l.pending) >= l.maxCount || l.totalBytes+msgBytes > l.maxBytes {
		return false, false, true, nil
	}

	payloadCopy := append([]byte(nil), payload...)
	ent := &pendingLiveDelivery{
		routeID:       routeID,
		deliveryID:    deliveryID,
		payload:       payloadCopy,
		sha256:        sha,
		createdAtUTC:  now.Format(time.RFC3339Nano),
		expiresAtUTC:  now.Add(ttl).Format(time.RFC3339Nano),
		deadline:      now.Add(l.ackTimeout),
		wakeKind:      wakeKind,
		persistOnFail: persistOnFail,
	}
	l.pending[k] = ent
	if l.byRoute[routeID] == nil {
		l.byRoute[routeID] = make(map[string]*pendingLiveDelivery, 4)
	}
	l.byRoute[routeID][deliveryID] = ent
	l.totalBytes += msgBytes
	l.onlineAttempted.Add(1)

	if !l.sweepRunning {
		l.sweepRunning = true
		l.wg.Add(1)
		go l.runSweeper()
	}
	return true, false, false, nil
}

// AbortUnsent cancels a staged delivery before fallback when no active WS could accept the frame.
func (l *liveRelayLedger) AbortUnsent(routeID, deliveryID string) {
	k := liveKey{routeID: routeID, deliveryID: deliveryID}
	l.mu.Lock()
	if ent, ok := l.pending[k]; ok {
		l.removePendingLocked(k, ent)
	}
	l.mu.Unlock()
}

func (l *liveRelayLedger) removePendingLocked(k liveKey, ent *pendingLiveDelivery) {
	delete(l.pending, k)
	if m := l.byRoute[k.routeID]; m != nil {
		delete(m, k.deliveryID)
		if len(m) == 0 {
			delete(l.byRoute, k.routeID)
		}
	}
	l.totalBytes -= int64(len(ent.payload))
	if l.totalBytes < 0 {
		l.totalBytes = 0
	}
	ent.payload = nil
}

// Ack resolves pending live deliveries in RAM (zero SQLite operations) and returns any
// remaining deliveryIDs that were not live-pending (e.g. durable fallback or offline envelopes).
func (l *liveRelayLedger) Ack(routeID string, deliveryIDs []string, now time.Time) (ackedRAM int64, remaining []string) {
	if len(deliveryIDs) == 0 {
		return 0, nil
	}

	// If any ID is concurrently transitioning from RAM to SQLite fallback, wait for that
	// write transaction to finish before checking durable storage so ACK never misses a row.
	var waits []chan struct{}
	l.mu.Lock()
	for _, id := range deliveryIDs {
		if ch, ok := l.inFallback[liveKey{routeID: routeID, deliveryID: id}]; ok {
			waits = append(waits, ch)
		}
	}
	l.mu.Unlock()
	for _, ch := range waits {
		<-ch
	}

	l.mu.Lock()
	for _, id := range deliveryIDs {
		if id == "" {
			continue
		}
		k := liveKey{routeID: routeID, deliveryID: id}
		if ent, ok := l.pending[k]; ok {
			sha := ent.sha256
			l.removePendingLocked(k, ent)
			l.recordDedupLocked(k, sha, now.Add(defaultLiveDedupTTL))
			ackedRAM++
			l.onlineAcked.Add(1)
			continue
		}
		remaining = append(remaining, id)
	}
	l.mu.Unlock()
	return ackedRAM, remaining
}

func (l *liveRelayLedger) runSweeper() {
	defer l.wg.Done()
	interval := l.ackTimeout / 4
	if interval < 50*time.Millisecond {
		interval = 50 * time.Millisecond
	}
	if interval > 500*time.Millisecond {
		interval = 500 * time.Millisecond
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-l.stopCh:
			return
		case <-ticker.C:
			expired, idle := l.popExpired(time.Now().UTC())
			if len(expired) > 0 {
				l.fallbackEntries(context.Background(), expired)
			}
			if idle {
				return
			}
		}
	}
}

func (l *liveRelayLedger) popExpired(now time.Time) (out []*pendingLiveDelivery, idle bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for k, ent := range l.pending {
		if !now.Before(ent.deadline) {
			done := make(chan struct{})
			if ent.persistOnFail {
				l.inFallback[k] = done
			}
			// Detach payload before removePendingLocked zeroes ent.payload
			cp := *ent
			l.removePendingLocked(k, ent)
			out = append(out, &cp)
		}
	}
	if len(l.pending) == 0 && len(l.inFallback) == 0 {
		l.sweepRunning = false
		idle = true
	}
	return out, idle
}

// FallbackRoute persists or discards pending live deliveries for routeID when its last active stream closes.
func (l *liveRelayLedger) FallbackRoute(routeID string) {
	l.mu.Lock()
	m := l.byRoute[routeID]
	if len(m) == 0 {
		l.mu.Unlock()
		return
	}
	items := make([]*pendingLiveDelivery, 0, len(m))
	for deliveryID, ent := range m {
		k := liveKey{routeID: routeID, deliveryID: deliveryID}
		if ent.persistOnFail {
			l.inFallback[k] = make(chan struct{})
		}
		cp := *ent
		items = append(items, &cp)
	}
	for _, cp := range items {
		k := liveKey{routeID: routeID, deliveryID: cp.deliveryID}
		if ent, ok := l.pending[k]; ok {
			l.removePendingLocked(k, ent)
		}
	}
	l.mu.Unlock()

	l.fallbackEntries(context.Background(), items)
}

// DropRoute discards any pending live state for a revoked route without persisting.
func (l *liveRelayLedger) DropRoute(routeID string) {
	l.mu.Lock()
	m := l.byRoute[routeID]
	for deliveryID, ent := range m {
		l.removePendingLocked(liveKey{routeID: routeID, deliveryID: deliveryID}, ent)
	}
	l.mu.Unlock()
}

func (l *liveRelayLedger) fallbackEntries(ctx context.Context, items []*pendingLiveDelivery) {
	if len(items) == 0 {
		return
	}
	now := time.Now().UTC()
	pushedRoutes := make(map[string]string)

	for _, ent := range items {
		k := liveKey{routeID: ent.routeID, deliveryID: ent.deliveryID}
		if !ent.persistOnFail {
			l.droppedLiveOnly.Add(1)
			ent.payload = nil
			continue
		}

		// Re-check route before persisting: revoked or expired routes must fail closed.
		route, err := l.srv.store.GetRoute(ctx, ent.routeID, now)
		if err != nil || route.Mode == "maximum" {
			l.droppedLiveOnly.Add(1)
			l.finishFallback(k)
			ent.payload = nil
			continue
		}

		_, deduped, enqErr := l.srv.store.EnqueueEnvelope(ctx, store.Envelope{
			RouteID:           ent.routeID,
			DeliveryID:        ent.deliveryID,
			PayloadCiphertext: ent.payload,
			CreatedAtUTC:      ent.createdAtUTC,
			ExpiresAtUTC:      ent.expiresAtUTC,
		}, now, l.srv.cfg.InactivityTTL)
		l.finishFallback(k)
		ent.payload = nil

		if enqErr != nil && !errors.Is(enqErr, store.ErrPayloadMismatch) {
			continue
		}
		if !deduped {
			l.fallbackPersisted.Add(1)
			l.srv.hub.notifyDurable(ent.routeID)
			if _, exists := pushedRoutes[ent.routeID]; !exists {
				pushedRoutes[ent.routeID] = ent.wakeKind
			}
		}
	}

	for routeID, wakeKind := range pushedRoutes {
		if pm, pErr := l.srv.store.GetPushMapping(ctx, routeID); pErr == nil && pm.PushEnabled {
			kind := push.WakeMessage
			if wakeKind == "call" {
				kind = push.WakeCall
			}
			_ = l.srv.push.SendWake(ctx, pm.Platform, pm.TokenOpaque, kind)
		}
	}
}

func (l *liveRelayLedger) finishFallback(k liveKey) {
	l.mu.Lock()
	ch, ok := l.inFallback[k]
	if ok {
		delete(l.inFallback, k)
	}
	l.mu.Unlock()
	if ok {
		close(ch)
	}
}

// Close stops the background sweeper and flushes Standard/High pending messages cleanly
// on graceful server shutdown without persisting Maximum/liveOnly messages.
func (l *liveRelayLedger) Close(ctx context.Context) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	l.closed = true
	close(l.stopCh)
	var items []*pendingLiveDelivery
	for k, ent := range l.pending {
		if ent.persistOnFail {
			l.inFallback[k] = make(chan struct{})
		}
		cp := *ent
		items = append(items, &cp)
	}
	l.pending = make(map[liveKey]*pendingLiveDelivery)
	l.byRoute = make(map[string]map[string]*pendingLiveDelivery)
	l.totalBytes = 0
	l.sweepRunning = false
	l.mu.Unlock()

	l.wg.Wait()
	if len(items) > 0 {
		l.fallbackEntries(ctx, items)
	}
}
