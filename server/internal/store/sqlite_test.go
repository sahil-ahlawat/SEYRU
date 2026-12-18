package store_test

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
	"github.com/sahil-ahlawat/SEYRU/server/migrations"
)

func openMigratedStore(t *testing.T, cfg store.PoolConfig) *store.SQLiteStore {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "test.db")
	st, err := store.OpenSQLiteWithConfig(dbPath, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, m := range []struct {
		ver int
		sql string
	}{
		{1, migrations.InitialUpSQL},
		{2, migrations.CallsAndAttestationUpSQL},
		{3, migrations.DeliveryDedupUpSQL},
	} {
		if err := st.ApplyMigrationSQL(ctx, m.ver, m.sql); err != nil {
			t.Fatal(err)
		}
	}
	return st
}

func TestRateLimitBoundedCapAndActiveThrottlePreservation(t *testing.T) {
	st, err := store.OpenSQLite(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	now := time.Now().UTC()
	ctx := context.Background()

	// Exhaust active throttled key first
	for i := 0; i < 5; i++ {
		ok, err := st.CheckRateLimit(ctx, "throttled:ip-1", 5, 0.1, now)
		if err != nil || !ok {
			t.Fatalf("expected initial token %d allowed, got ok=%v err=%v", i, ok, err)
		}
	}
	if ok, _ := st.CheckRateLimit(ctx, "throttled:ip-1", 5, 0.1, now); ok {
		t.Fatalf("expected throttled:ip-1 to be rate limited")
	}

	// Flood 22,000 unique churn keys (> rateMaxBuckets=16384)
	for i := 0; i < 22000; i++ {
		_, err := st.CheckRateLimit(ctx, fmt.Sprintf("flood:%d", i), 5, 0.1, now.Add(time.Millisecond))
		if err != nil {
			t.Fatal(err)
		}
	}

	if got := st.RateBucketCount(); got > 16400 {
		t.Fatalf("rateBuckets exceeded hard cap bound: got %d", got)
	}
	// Active throttled key MUST NOT have been evicted to grant capacity
	if ok, _ := st.CheckRateLimit(ctx, "throttled:ip-1", 5, 0.1, now.Add(time.Second)); ok {
		t.Fatalf("active throttled bucket was evicted during key churn")
	}
}

func TestPostAckDedupUsedBytesExpiryAndQueryPlan(t *testing.T) {
	for _, splitPool := range []bool{false, true} {
		name := "unified"
		if splitPool {
			name = "split_1w_2r"
		}
		t.Run(name, func(t *testing.T) {
			st := openMigratedStore(t, store.PoolConfig{
				MaxOpenConns:  4,
				MaxIdleConns:  2,
				CacheSizeKB:   -2048,
				Synchronous:   "FULL",
				SplitReadPool: splitPool,
			})
			ctx := context.Background()
			now := time.Now().UTC()

			err := st.CreateRoute(ctx, store.Route{
				RouteID:       "r1",
				OwnerPubKey:   "pub",
				WriteDigest:   []byte{1},
				ReadDigest:    []byte{2},
				PushDigest:    []byte{3},
				Mode:          "high",
				QuotaBytes:    4096,
				CreatedAtUTC:  now.Format(time.RFC3339Nano),
				LastActiveUTC: now.Format(time.RFC3339Nano),
				ExpiresAtUTC:  now.Add(24 * time.Hour).Format(time.RFC3339Nano),
			})
			if err != nil {
				t.Fatal(err)
			}

			// Verify query plan uses composite route+seq index without temp sort
			plan, err := st.ExplainPendingQueryPlan(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(plan, "idx_envelopes_route_seq") || strings.Contains(plan, "TEMP B-TREE") {
				t.Fatalf("unexpected pending query plan: %s", plan)
			}

			// Enqueue -> ACK -> retry same deliveryId MUST still dedupe!
			payload := make([]byte, 200)
			e1, dedup, err := st.EnqueueEnvelope(ctx, store.Envelope{
				RouteID:           "r1",
				DeliveryID:        "deliv-1",
				PayloadCiphertext: payload,
				CreatedAtUTC:      now.Format(time.RFC3339Nano),
				ExpiresAtUTC:      now.Add(time.Hour).Format(time.RFC3339Nano),
			}, now, 24*time.Hour)
			if err != nil || dedup {
				t.Fatalf("enqueue 1 failed: dedup=%v err=%v", dedup, err)
			}
			if deleted, err := st.AckEnvelopes(ctx, "r1", []string{"deliv-1"}); err != nil || deleted != 1 {
				t.Fatalf("ack failed: deleted=%d err=%v", deleted, err)
			}
			eRetry, dedupRetry, err := st.EnqueueEnvelope(ctx, store.Envelope{
				RouteID:           "r1",
				DeliveryID:        "deliv-1",
				PayloadCiphertext: payload,
				CreatedAtUTC:      now.Format(time.RFC3339Nano),
				ExpiresAtUTC:      now.Add(time.Hour).Format(time.RFC3339Nano),
			}, now, 24*time.Hour)
			if err != nil || !dedupRetry || eRetry.Seq != e1.Seq {
				t.Fatalf("expected post-ACK dedupe with seq=%d, got seq=%d dedup=%v err=%v", e1.Seq, eRetry.Seq, dedupRetry, err)
			}
			if _, _, err := st.EnqueueEnvelope(ctx, store.Envelope{
				RouteID:           "r1",
				DeliveryID:        "deliv-1",
				PayloadCiphertext: []byte("tampered"),
				CreatedAtUTC:      now.Format(time.RFC3339Nano),
				ExpiresAtUTC:      now.Add(time.Hour).Format(time.RFC3339Nano),
			}, now, 24*time.Hour); err != store.ErrPayloadMismatch {
				t.Fatalf("expected ErrPayloadMismatch on post-ACK different payload, got %v", err)
			}

			// Verify expired envelope releases used_bytes exactly once on SweepExpired
			_, _, err = st.EnqueueEnvelope(ctx, store.Envelope{
				RouteID:           "r1",
				DeliveryID:        "exp-1",
				PayloadCiphertext: make([]byte, 500),
				CreatedAtUTC:      now.Format(time.RFC3339Nano),
				ExpiresAtUTC:      now.Add(5 * time.Second).Format(time.RFC3339Nano),
			}, now, 24*time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			rBefore, _ := st.GetRoute(ctx, "r1", now)
			if rBefore.UsedBytes != 500 {
				t.Fatalf("expected used_bytes=500, got %d", rBefore.UsedBytes)
			}
			if _, err := st.SweepExpired(ctx, now.Add(10*time.Second)); err != nil {
				t.Fatal(err)
			}
			rAfter, _ := st.GetRoute(ctx, "r1", now.Add(10*time.Second))
			if rAfter.UsedBytes != 0 {
				t.Fatalf("expected used_bytes=0 after expiry sweep, got %d", rAfter.UsedBytes)
			}
		})
	}
}
