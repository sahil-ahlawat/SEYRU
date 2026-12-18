package api

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
)

var (
	ErrTooManyStreams      = errors.New("max active streams reached")
	ErrTooManyRoutes       = errors.New("max subscriptions per session reached")
	ErrSessionQueueFull    = errors.New("session live queue full")
	ErrLiveSessionRequired = errors.New("maximum mode requires live active session")
)

type liveMessage struct {
	RouteID           string
	DeliveryID        string
	Seq               int64
	PayloadCiphertext []byte
	CreatedAtUTC      string
	ExpiresAtUTC      string
	LiveOnly          bool
	LiveRelay         bool
}

type routeSubState struct {
	routeID     string
	chanHandle  string
	mode        string
	liveActive  bool
	afterSeq    int64
	liveSeq     int64
	dirty       bool
	revoked     bool
	queuedReady bool
	liveQueue   []liveMessage
}

type deliveryWorkItem struct {
	kind       string // "control", "revoked", "route"
	routeID    string
	chanHandle string
	control    []byte
}

// deliverySession manages coalesced wakeups and fair round-robin route delivery for one socket
// (/v1/stream single-route or /v1/mux multi-route) without holding hub locks across DB/network I/O.
type deliverySession struct {
	id           uint64
	kind         string // "stream" or "mux"
	ctx          context.Context
	cancel       context.CancelFunc
	wakeCh       chan struct{}
	maxRoutes    int
	maxLiveCount int
	maxLiveBytes int64

	mu              sync.Mutex
	routes          map[string]*routeSubState
	byHandle        map[string]*routeSubState
	readyQueue      []string
	controlQueue    [][]byte
	revokedHandles  []string
	liveCount       int
	liveBytes       int64
	nextChanSeq     uint64
	closed          bool
	lastTrafficNano atomic.Int64
}

type deliveryHub struct {
	nextID      atomic.Uint64
	maxSessions int

	mu       sync.RWMutex
	sessions map[*deliverySession]struct{}
	byRoute  map[string]map[*deliverySession]struct{}
}

func newDeliveryHub(maxSessions int) *deliveryHub {
	if maxSessions <= 0 {
		maxSessions = 4096
	}
	return &deliveryHub{
		maxSessions: maxSessions,
		sessions:    make(map[*deliverySession]struct{}),
		byRoute:     make(map[string]map[*deliverySession]struct{}),
	}
}

func (h *deliveryHub) newSession(
	parentCtx context.Context,
	kind string,
	maxRoutes int,
	maxLiveCount int,
	maxLiveBytes int64,
) (*deliverySession, error) {
	if maxRoutes <= 0 {
		maxRoutes = 256
	}
	if maxLiveCount <= 0 {
		maxLiveCount = 64
	}
	if maxLiveBytes <= 0 {
		maxLiveBytes = 512 * 1024
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.sessions) >= h.maxSessions {
		return nil, ErrTooManyStreams
	}
	ctx, cancel := context.WithCancel(parentCtx)
	sess := &deliverySession{
		id:           h.nextID.Add(1),
		kind:         kind,
		ctx:          ctx,
		cancel:       cancel,
		wakeCh:       make(chan struct{}, 1),
		maxRoutes:    maxRoutes,
		maxLiveCount: maxLiveCount,
		maxLiveBytes: maxLiveBytes,
		routes:       make(map[string]*routeSubState),
		byHandle:     make(map[string]*routeSubState),
	}
	sess.touchTraffic()
	h.sessions[sess] = struct{}{}
	return sess, nil
}

func (s *deliverySession) touchTraffic() {
	s.lastTrafficNano.Store(time.Now().UnixNano())
}

// Always locks h.mu before sess.mu to avoid lock inversion.
// Returns routes that no longer have any active live-delivery subscriber.
func (h *deliveryHub) removeSession(sess *deliverySession) []string {
	if sess == nil {
		return nil
	}
	h.mu.Lock()
	delete(h.sessions, sess)
	sess.mu.Lock()
	sess.closed = true
	routeIDs := make([]string, 0, len(sess.routes))
	for rid, st := range sess.routes {
		routeIDs = append(routeIDs, rid)
		st.liveQueue = nil
	}
	sess.routes = nil
	sess.byHandle = nil
	sess.readyQueue = nil
	sess.controlQueue = nil
	sess.revokedHandles = nil
	sess.liveCount = 0
	sess.liveBytes = 0
	sess.mu.Unlock()

	var maybeOrphaned []string
	for _, rid := range routeIDs {
		if m := h.byRoute[rid]; m != nil {
			delete(m, sess)
			if len(m) == 0 {
				delete(h.byRoute, rid)
			}
			maybeOrphaned = append(maybeOrphaned, rid)
		}
	}
	h.mu.Unlock()
	sess.cancel()

	var orphaned []string
	for _, rid := range maybeOrphaned {
		if !h.hasActiveSubscriber(rid) {
			orphaned = append(orphaned, rid)
		}
	}
	return orphaned
}

func (h *deliveryHub) subscribe(
	sess *deliverySession,
	route store.Route,
	afterSeq int64,
	liveActive bool,
) (string, error) {
	return h.subscribeInternal(sess, route, afterSeq, liveActive, true)
}

func (h *deliveryHub) subscribeDeferred(
	sess *deliverySession,
	route store.Route,
	afterSeq int64,
	liveActive bool,
) (string, error) {
	return h.subscribeInternal(sess, route, afterSeq, liveActive, false)
}

func (h *deliveryHub) activateSubscribed(sess *deliverySession, routeIDs []string) {
	if len(routeIDs) == 0 {
		return
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed {
		return
	}
	for _, rid := range routeIDs {
		if st, ok := sess.routes[rid]; ok && !st.revoked && st.dirty {
			sess.enqueueReadyLocked(st)
		}
	}
	sess.signalWake()
}

func (h *deliveryHub) subscribeInternal(
	sess *deliverySession,
	route store.Route,
	afterSeq int64,
	liveActive bool,
	wakeNow bool,
) (string, error) {
	if route.Mode == "maximum" && !liveActive {
		return "", ErrLiveSessionRequired
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	sess.mu.Lock()
	defer sess.mu.Unlock()

	if sess.closed {
		return "", context.Canceled
	}
	if existing, ok := sess.routes[route.RouteID]; ok {
		if afterSeq > existing.afterSeq {
			existing.afterSeq = afterSeq
		}
		existing.liveActive = liveActive
		existing.mode = route.Mode
		if route.Mode != "maximum" {
			existing.dirty = true
			if wakeNow {
				sess.enqueueReadyLocked(existing)
			}
		}
		if wakeNow {
			sess.signalWake()
		}
		return existing.chanHandle, nil
	}
	if len(sess.routes) >= sess.maxRoutes {
		return "", ErrTooManyRoutes
	}

	handle := ""
	if sess.kind == "mux" {
		sess.nextChanSeq++
		handle = fmt.Sprintf("c%d", sess.nextChanSeq)
	}
	st := &routeSubState{
		routeID:    route.RouteID,
		chanHandle: handle,
		mode:       route.Mode,
		liveActive: liveActive,
		afterSeq:   afterSeq,
		dirty:      route.Mode != "maximum",
	}
	sess.routes[route.RouteID] = st
	if handle != "" {
		sess.byHandle[handle] = st
	}
	if st.dirty && wakeNow {
		sess.enqueueReadyLocked(st)
	}
	if h.byRoute[route.RouteID] == nil {
		h.byRoute[route.RouteID] = make(map[*deliverySession]struct{})
	}
	h.byRoute[route.RouteID][sess] = struct{}{}
	if wakeNow {
		sess.signalWake()
	}
	return handle, nil
}

func (h *deliveryHub) unsubscribeHandle(sess *deliverySession, chanHandle string) (string, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	sess.mu.Lock()
	defer sess.mu.Unlock()

	if sess.closed {
		return "", false
	}
	st, ok := sess.byHandle[chanHandle]
	if !ok {
		return "", false
	}
	routeID := st.routeID
	for _, m := range st.liveQueue {
		sess.liveCount--
		sess.liveBytes -= int64(len(m.PayloadCiphertext))
	}
	st.liveQueue = nil
	delete(sess.byHandle, chanHandle)
	delete(sess.routes, routeID)

	if m := h.byRoute[routeID]; m != nil {
		delete(m, sess)
		if len(m) == 0 {
			delete(h.byRoute, routeID)
		}
	}
	return routeID, true
}

func (h *deliveryHub) setLiveActive(sess *deliverySession, chanHandle string, active bool) (routeID string, becameInactive bool) {
	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		return "", false
	}
	st, ok := sess.byHandle[chanHandle]
	if !ok {
		sess.mu.Unlock()
		return "", false
	}
	prev := st.liveActive
	st.liveActive = active
	routeID = st.routeID
	sess.mu.Unlock()
	if prev && !active && !h.hasActiveSubscriber(routeID) {
		return routeID, true
	}
	return routeID, false
}

func (h *deliveryHub) resolveChannelRoute(sess *deliverySession, chanHandle string) (string, bool) {
	if sess == nil || chanHandle == "" {
		return "", false
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed {
		return "", false
	}
	st, ok := sess.byHandle[chanHandle]
	if !ok || st.revoked {
		return "", false
	}
	return st.routeID, true
}

func (h *deliveryHub) pushEphemeralToRoute(routeID string, buildFrame func(chanHandle string) []byte) {
	h.mu.RLock()
	targets := h.snapshotRouteTargetsLocked(routeID)
	h.mu.RUnlock()

	for _, sess := range targets {
		sess.mu.Lock()
		if sess.closed {
			sess.mu.Unlock()
			continue
		}
		st, ok := sess.routes[routeID]
		if !ok || st.revoked || !st.liveActive {
			sess.mu.Unlock()
			continue
		}
		ch := st.chanHandle
		sess.mu.Unlock()
		if ch != "" {
			if frame := buildFrame(ch); len(frame) > 0 {
				sess.pushControlFrameBounded(frame, 128)
			}
		}
	}
}

func (h *deliveryHub) hasActiveSubscriber(routeID string) bool {
	h.mu.RLock()
	targets := h.snapshotRouteTargetsLocked(routeID)
	h.mu.RUnlock()

	for _, sess := range targets {
		if sess.isRouteLiveActive(routeID) {
			return true
		}
	}
	return false
}

func (h *deliveryHub) notifyDurable(routeID string) {
	h.mu.RLock()
	targets := h.snapshotRouteTargetsLocked(routeID)
	h.mu.RUnlock()

	for _, sess := range targets {
		sess.markDirty(routeID)
	}
}

func (h *deliveryHub) deliverLiveOnly(routeID string, msg liveMessage) (deliveredCount int, rejectedFull bool) {
	h.mu.RLock()
	targets := h.snapshotRouteTargetsLocked(routeID)
	h.mu.RUnlock()

	for _, sess := range targets {
		accepted, full := sess.enqueueLive(msg)
		if accepted {
			deliveredCount++
		}
		if full {
			rejectedFull = true
		}
	}
	return deliveredCount, rejectedFull
}

func (h *deliveryHub) revokeRoute(routeID string) {
	h.mu.Lock()
	targets := h.snapshotRouteTargetsLocked(routeID)
	delete(h.byRoute, routeID)
	h.mu.Unlock()

	for _, sess := range targets {
		if sess.kind == "stream" {
			sess.cancel()
			continue
		}
		sess.markRouteRevoked(routeID)
	}
}

func (h *deliveryHub) snapshotRouteTargetsLocked(routeID string) []*deliverySession {
	m := h.byRoute[routeID]
	if len(m) == 0 {
		return nil
	}
	out := make([]*deliverySession, 0, len(m))
	for sess := range m {
		out = append(out, sess)
	}
	return out
}

func (s *deliverySession) signalWake() {
	select {
	case s.wakeCh <- struct{}{}:
	default:
	}
}

func (s *deliverySession) enqueueReadyLocked(st *routeSubState) {
	if st.queuedReady || st.revoked {
		return
	}
	st.queuedReady = true
	s.readyQueue = append(s.readyQueue, st.routeID)
}

func (s *deliverySession) markDirty(routeID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	st, ok := s.routes[routeID]
	if !ok || st.revoked {
		return
	}
	st.dirty = true
	s.enqueueReadyLocked(st)
	s.signalWake()
}

func (s *deliverySession) isRouteLiveActive(routeID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	st, ok := s.routes[routeID]
	if !ok || st.revoked {
		return false
	}
	return st.liveActive
}

func (s *deliverySession) enqueueLive(msg liveMessage) (accepted bool, full bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false, false
	}
	st, ok := s.routes[msg.RouteID]
	if !ok || st.revoked || !st.liveActive {
		return false, false
	}
	msgBytes := int64(len(msg.PayloadCiphertext))
	if s.liveCount >= s.maxLiveCount || s.liveBytes+msgBytes > s.maxLiveBytes {
		return false, true
	}
	if st.liveSeq < st.afterSeq {
		st.liveSeq = st.afterSeq
	}
	st.liveSeq++
	msg.Seq = st.liveSeq
	st.liveQueue = append(st.liveQueue, msg)
	s.liveCount++
	s.liveBytes += msgBytes
	s.enqueueReadyLocked(st)
	s.signalWake()
	return true, false
}

func (s *deliverySession) markRouteRevoked(routeID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	st, ok := s.routes[routeID]
	if !ok {
		return
	}
	st.revoked = true
	for _, m := range st.liveQueue {
		s.liveCount--
		s.liveBytes -= int64(len(m.PayloadCiphertext))
	}
	st.liveQueue = nil
	delete(s.routes, routeID)
	if st.chanHandle != "" {
		delete(s.byHandle, st.chanHandle)
		s.revokedHandles = append(s.revokedHandles, st.chanHandle)
	}
	s.signalWake()
}

func (s *deliverySession) pushControlFrameBounded(frame []byte, maxLen int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || (maxLen > 0 && len(s.controlQueue) >= maxLen) {
		return false
	}
	s.controlQueue = append(s.controlQueue, frame)
	s.signalWake()
	return true
}

func (s *deliverySession) pushControlFrame(frame []byte) {
	s.pushControlFrameBounded(frame, 128)
}

func (s *deliverySession) nextWorkItem() (deliveryWorkItem, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return deliveryWorkItem{}, false
	}
	if len(s.controlQueue) > 0 {
		frame := s.controlQueue[0]
		s.controlQueue = s.controlQueue[1:]
		return deliveryWorkItem{kind: "control", control: frame}, true
	}
	if len(s.revokedHandles) > 0 {
		ch := s.revokedHandles[0]
		s.revokedHandles = s.revokedHandles[1:]
		return deliveryWorkItem{kind: "revoked", chanHandle: ch}, true
	}
	for len(s.readyQueue) > 0 {
		rid := s.readyQueue[0]
		s.readyQueue = s.readyQueue[1:]
		st, ok := s.routes[rid]
		if !ok || st.revoked {
			continue
		}
		st.queuedReady = false
		return deliveryWorkItem{
			kind:       "route",
			routeID:    rid,
			chanHandle: st.chanHandle,
		}, true
	}
	return deliveryWorkItem{}, false
}

// beginRouteDrain atomically snapshots cursor and ensures durable catch-up finishes before live RAM frames.
func (s *deliverySession) beginRouteDrain(routeID string) (chanHandle string, mode string, afterSeq int64, liveBatch []liveMessage, needDurable bool, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return "", "", 0, nil, false, false
	}
	st, exists := s.routes[routeID]
	if !exists || st.revoked {
		return "", "", 0, nil, false, false
	}
	chanHandle = st.chanHandle
	mode = st.mode
	afterSeq = st.afterSeq
	needDurable = st.dirty && st.mode != "maximum"
	st.dirty = false
	if !needDurable && len(st.liveQueue) > 0 {
		liveBatch = st.liveQueue
		st.liveQueue = nil
		baseSeq := st.afterSeq
		for i := range liveBatch {
			s.liveCount--
			s.liveBytes -= int64(len(liveBatch[i].PayloadCiphertext))
			if liveBatch[i].Seq <= baseSeq {
				baseSeq++
				liveBatch[i].Seq = baseSeq
			} else {
				baseSeq = liveBatch[i].Seq
			}
			if baseSeq > st.liveSeq {
				st.liveSeq = baseSeq
			}
		}
	}
	return chanHandle, mode, afterSeq, liveBatch, needDurable, true
}

func (s *deliverySession) finishRouteDrain(routeID string, newAfterSeq int64, hasMore bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	st, exists := s.routes[routeID]
	if !exists || st.revoked {
		return
	}
	if newAfterSeq > st.afterSeq {
		st.afterSeq = newAfterSeq
	}
	if hasMore {
		st.dirty = true
	}
	if st.dirty || len(st.liveQueue) > 0 {
		s.enqueueReadyLocked(st)
		s.signalWake()
	}
}
