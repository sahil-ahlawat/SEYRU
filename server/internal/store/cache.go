package store

import (
	"sync"
	"sync/atomic"
	"time"
)

// RouteCacheStats reports bounded route/push authorization cache efficiency.
type RouteCacheStats struct {
	MaxEntries    int    `json:"max_entries"`
	RouteEntries  int    `json:"route_entries"`
	PushEntries   int    `json:"push_entries"`
	RouteHits     uint64 `json:"route_hits"`
	RouteMisses   uint64 `json:"route_misses"`
	PushHits      uint64 `json:"push_hits"`
	PushMisses    uint64 `json:"push_misses"`
	Invalidations uint64 `json:"invalidations"`
}

type routeCacheEntry struct {
	route      Route
	notFound   bool
	gone       bool
	cachedAtNs int64
}

type pushCacheEntry struct {
	mapping    PushMapping
	found      bool
	cachedAtNs int64
}

// authCache provides a strictly bounded, TTL-limited, immediately-invalidated
// lookup cache for route capability digests and encrypted push mappings.
type authCache struct {
	mu         sync.RWMutex
	maxEntries int
	ttlNs      int64
	routes     map[string]routeCacheEntry
	routeOrder []string
	pushes     map[string]pushCacheEntry
	pushOrder  []string

	routeHits     atomic.Uint64
	routeMisses   atomic.Uint64
	pushHits      atomic.Uint64
	pushMisses    atomic.Uint64
	invalidations atomic.Uint64
}

func newAuthCache(maxEntries int, ttl time.Duration) *authCache {
	if maxEntries <= 0 {
		maxEntries = 8192
	}
	if ttl <= 0 {
		ttl = 30 * time.Second
	}
	return &authCache{
		maxEntries: maxEntries,
		ttlNs:      ttl.Nanoseconds(),
		routes:     make(map[string]routeCacheEntry, minInt(maxEntries, 256)),
		pushes:     make(map[string]pushCacheEntry, minInt(maxEntries, 256)),
	}
}

func (c *authCache) configure(maxEntries int, ttl time.Duration) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if maxEntries >= 0 {
		c.maxEntries = maxEntries
	}
	if ttl > 0 {
		c.ttlNs = ttl.Nanoseconds()
	}
	if c.maxEntries == 0 {
		c.routes = make(map[string]routeCacheEntry)
		c.routeOrder = nil
		c.pushes = make(map[string]pushCacheEntry)
		c.pushOrder = nil
		return
	}
	for len(c.routes) > c.maxEntries && len(c.routeOrder) > 0 {
		oldest := c.routeOrder[0]
		c.routeOrder = c.routeOrder[1:]
		delete(c.routes, oldest)
	}
	for len(c.pushes) > c.maxEntries && len(c.pushOrder) > 0 {
		oldest := c.pushOrder[0]
		c.pushOrder = c.pushOrder[1:]
		delete(c.pushes, oldest)
	}
}

func (c *authCache) getRoute(routeID string, now time.Time) (Route, error, bool) {
	if c == nil || c.maxEntries == 0 {
		return Route{}, nil, false
	}
	nowNs := now.UnixNano()
	c.mu.RLock()
	ent, ok := c.routes[routeID]
	ttlNs := c.ttlNs
	c.mu.RUnlock()
	if !ok {
		c.routeMisses.Add(1)
		return Route{}, nil, false
	}
	if nowNs-ent.cachedAtNs > ttlNs {
		c.mu.Lock()
		if cur, still := c.routes[routeID]; still && nowNs-cur.cachedAtNs > c.ttlNs {
			delete(c.routes, routeID)
		}
		c.mu.Unlock()
		c.routeMisses.Add(1)
		return Route{}, nil, false
	}
	if ent.gone {
		c.routeHits.Add(1)
		return Route{}, ErrGone, true
	}
	if ent.notFound {
		c.routeHits.Add(1)
		return Route{}, ErrNotFound, true
	}
	exp, err := time.Parse(time.RFC3339Nano, ent.route.ExpiresAtUTC)
	if err == nil && !now.Before(exp) {
		c.invalidateRoute(routeID)
		c.routeHits.Add(1)
		return Route{}, ErrGone, true
	}
	c.routeHits.Add(1)
	return cloneRoute(ent.route), nil, true
}

func (c *authCache) putRoute(routeID string, r Route, err error, now time.Time) {
	if c == nil || c.maxEntries == 0 || routeID == "" {
		return
	}
	var ent routeCacheEntry
	ent.cachedAtNs = now.UnixNano()
	switch err {
	case nil:
		ent.route = cloneRoute(r)
	case ErrNotFound:
		ent.notFound = true
	case ErrGone:
		ent.gone = true
	default:
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.maxEntries == 0 {
		return
	}
	if _, existed := c.routes[routeID]; !existed {
		for len(c.routes) >= c.maxEntries && len(c.routeOrder) > 0 {
			oldest := c.routeOrder[0]
			c.routeOrder = c.routeOrder[1:]
			delete(c.routes, oldest)
		}
		c.routeOrder = append(c.routeOrder, routeID)
		if len(c.routeOrder) > c.maxEntries*2 {
			// Compact dead entries from FIFO ring to guarantee bounded slice growth.
			compact := make([]string, 0, len(c.routes))
			for _, id := range c.routeOrder {
				if _, ok := c.routes[id]; ok {
					compact = append(compact, id)
				}
			}
			c.routeOrder = compact
		}
	}
	c.routes[routeID] = ent
}

func (c *authCache) invalidateRoute(routeID string) {
	if c == nil || routeID == "" {
		return
	}
	c.mu.Lock()
	delete(c.routes, routeID)
	delete(c.pushes, routeID)
	c.mu.Unlock()
	c.invalidations.Add(1)
}

func (c *authCache) invalidateAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.routes = make(map[string]routeCacheEntry, minInt(maxInt(c.maxEntries, 16), 256))
	c.routeOrder = nil
	c.pushes = make(map[string]pushCacheEntry, minInt(maxInt(c.maxEntries, 16), 256))
	c.pushOrder = nil
	c.mu.Unlock()
	c.invalidations.Add(1)
}

func (c *authCache) getPush(routeID string, now time.Time) (PushMapping, bool, bool) {
	if c == nil || c.maxEntries == 0 {
		return PushMapping{}, false, false
	}
	nowNs := now.UnixNano()
	c.mu.RLock()
	ent, ok := c.pushes[routeID]
	ttlNs := c.ttlNs
	c.mu.RUnlock()
	if !ok {
		c.pushMisses.Add(1)
		return PushMapping{}, false, false
	}
	if nowNs-ent.cachedAtNs > ttlNs {
		c.mu.Lock()
		if cur, still := c.pushes[routeID]; still && nowNs-cur.cachedAtNs > c.ttlNs {
			delete(c.pushes, routeID)
		}
		c.mu.Unlock()
		c.pushMisses.Add(1)
		return PushMapping{}, false, false
	}
	c.pushHits.Add(1)
	return ent.mapping, ent.found, true
}

func (c *authCache) putPush(routeID string, p PushMapping, found bool, now time.Time) {
	if c == nil || c.maxEntries == 0 || routeID == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.maxEntries == 0 {
		return
	}
	if _, existed := c.pushes[routeID]; !existed {
		for len(c.pushes) >= c.maxEntries && len(c.pushOrder) > 0 {
			oldest := c.pushOrder[0]
			c.pushOrder = c.pushOrder[1:]
			delete(c.pushes, oldest)
		}
		c.pushOrder = append(c.pushOrder, routeID)
		if len(c.pushOrder) > c.maxEntries*2 {
			compact := make([]string, 0, len(c.pushes))
			for _, id := range c.pushOrder {
				if _, ok := c.pushes[id]; ok {
					compact = append(compact, id)
				}
			}
			c.pushOrder = compact
		}
	}
	c.pushes[routeID] = pushCacheEntry{
		mapping:    p,
		found:      found,
		cachedAtNs: now.UnixNano(),
	}
}

func (c *authCache) invalidatePush(routeID string) {
	if c == nil || routeID == "" {
		return
	}
	c.mu.Lock()
	delete(c.pushes, routeID)
	c.mu.Unlock()
	c.invalidations.Add(1)
}

func (c *authCache) stats() RouteCacheStats {
	if c == nil {
		return RouteCacheStats{}
	}
	c.mu.RLock()
	st := RouteCacheStats{
		MaxEntries:    c.maxEntries,
		RouteEntries:  len(c.routes),
		PushEntries:   len(c.pushes),
		RouteHits:     c.routeHits.Load(),
		RouteMisses:   c.routeMisses.Load(),
		PushHits:      c.pushHits.Load(),
		PushMisses:    c.pushMisses.Load(),
		Invalidations: c.invalidations.Load(),
	}
	c.mu.RUnlock()
	return st
}

func cloneRoute(r Route) Route {
	out := r
	if len(r.WriteDigest) > 0 {
		out.WriteDigest = append([]byte(nil), r.WriteDigest...)
	}
	if len(r.ReadDigest) > 0 {
		out.ReadDigest = append([]byte(nil), r.ReadDigest...)
	}
	if len(r.PushDigest) > 0 {
		out.PushDigest = append([]byte(nil), r.PushDigest...)
	}
	return out
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
