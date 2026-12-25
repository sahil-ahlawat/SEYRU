package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"runtime/debug"
	"syscall"
	"time"

	"github.com/sahil-ahlawat/SEYRU/server/internal/api"
	"github.com/sahil-ahlawat/SEYRU/server/internal/blob"
	"github.com/sahil-ahlawat/SEYRU/server/internal/config"
	"github.com/sahil-ahlawat/SEYRU/server/internal/push"
	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
	"github.com/sahil-ahlawat/SEYRU/server/migrations"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	cfg := config.LoadFromEnv()

	if cfg.GoMemLimitMiB > 0 {
		debug.SetMemoryLimit(cfg.GoMemLimitMiB << 20)
	}

	st, err := store.OpenSQLiteWithConfig(cfg.DBPath, store.PoolConfig{
		MaxOpenConns:      cfg.SQLiteMaxOpenConns,
		MaxIdleConns:      cfg.SQLiteMaxIdleConns,
		CacheSizeKB:       cfg.SQLiteCacheSizeKB,
		Synchronous:       cfg.SQLiteSynchronous,
		SplitReadPool:     cfg.SQLiteSplitReadPool,
		JournalSizeLimit:  cfg.SQLiteJournalLimitBytes,
		WALAutoCheckpoint: 1000,
	})
	if err != nil {
		logger.Error("failed_open_db", "err", err.Error())
		os.Exit(1)
	}
	defer func() { _ = st.Close() }()

	if err := st.ApplyMigrationSQL(context.Background(), 1, migrations.InitialUpSQL); err != nil {
		logger.Error("failed_apply_migration_1", "err", err.Error())
		os.Exit(1)
	}
	if err := st.ApplyMigrationSQL(context.Background(), 2, migrations.CallsAndAttestationUpSQL); err != nil {
		logger.Error("failed_apply_migration_2", "err", err.Error())
		os.Exit(1)
	}
	if err := st.ApplyMigrationSQL(context.Background(), 3, migrations.DeliveryDedupUpSQL); err != nil {
		logger.Error("failed_apply_migration_3", "err", err.Error())
		os.Exit(1)
	}
	if err := st.ApplyMigrationSQL(context.Background(), 4, migrations.InviteShortCodesUpSQL); err != nil {
		logger.Error("failed_apply_migration_4", "err", err.Error())
		os.Exit(1)
	}
	if err := st.ApplyMigrationSQL(context.Background(), 5, migrations.IdentityHandlesUpSQL); err != nil {
		logger.Error("failed_apply_migration_5", "err", err.Error())
		os.Exit(1)
	}

	blobStore, err := blob.NewLocalBlobStore(cfg.BlobDir)
	if err != nil {
		logger.Error("failed_open_blob_store", "err", err.Error())
		os.Exit(1)
	}

	pushDisp, pushWarnings, err := push.NewDispatcherFromConfig(cfg)
	if err != nil {
		logger.Error("failed_init_push_dispatcher", "err", err.Error())
		os.Exit(1)
	}
	for _, w := range pushWarnings {
		logger.Warn("push_config_notice", "notice", w)
	}

	srv := api.NewServer(cfg, st, blobStore, pushDisp, logger)

	publicHTTP := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           srv.PublicRouter(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	adminHTTP := &http.Server{
		Addr:              cfg.AdminListenAddr,
		Handler:           srv.AdminRouter(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// 1-minute background expiry sweeper (B02)
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				paths, sweepErr := st.SweepExpired(ctx, time.Now().UTC())
				if sweepErr == nil {
					for _, p := range paths {
						_ = blobStore.RemoveBlob(p)
					}
				}
			}
		}
	}()

	go func() {
		logger.Info("admin_server_listening", "addr", cfg.AdminListenAddr)
		if err := adminHTTP.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logger.Error("admin_server_failed", "err", err.Error())
		}
	}()

	go func() {
		logger.Info("public_server_listening", "addr", cfg.ListenAddr)
		var serveErr error
		if cfg.TLSCertFile != "" && cfg.TLSKeyFile != "" {
			serveErr = publicHTTP.ListenAndServeTLS(cfg.TLSCertFile, cfg.TLSKeyFile)
		} else {
			serveErr = publicHTTP.ListenAndServe()
		}
		if serveErr != nil && serveErr != http.ErrServerClosed {
			logger.Error("public_server_failed", "err", serveErr.Error())
			stop()
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = publicHTTP.Shutdown(shutdownCtx)
	_ = adminHTTP.Shutdown(shutdownCtx)
	srv.Close(shutdownCtx)
	logger.Info("server_stopped")
}
