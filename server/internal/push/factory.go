package push

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/sahil-ahlawat/SEYRU/server/internal/config"
)

// NewDispatcherFromConfig constructs production FCM HTTP v1 and APNs HTTP/2 dispatchers when credentials exist,
// falling back safely to NoopSilentDispatcher (zero memory growth) unless SEYRU_PUSH_MODE=strict.
func NewDispatcherFromConfig(cfg config.Config) (Dispatcher, []string, error) {
	var warnings []string

	fcmDisp, fcmWarn, err := buildFCMFromConfig(cfg)
	if err != nil {
		return nil, warnings, err
	}
	if fcmWarn != "" {
		warnings = append(warnings, fcmWarn)
	}

	apnsDisp, apnsWarn, err := buildAPNsFromConfig(cfg)
	if err != nil {
		return nil, warnings, err
	}
	if apnsWarn != "" {
		warnings = append(warnings, apnsWarn)
	}

	mode := strings.ToLower(strings.TrimSpace(cfg.PushMode))
	if mode == "disabled" {
		return NoopSilentDispatcher{}, warnings, nil
	}

	if fcmDisp == nil {
		if mode == "strict" {
			return nil, warnings, fmt.Errorf("push strict mode requires FCM configuration: %w", ErrPushUnconfigured)
		}
		fcmDisp = NoopSilentDispatcher{}
	}
	if apnsDisp == nil {
		if mode == "strict" {
			return nil, warnings, fmt.Errorf("push strict mode requires APNs configuration: %w", ErrPushUnconfigured)
		}
		apnsDisp = NoopSilentDispatcher{}
	}

	return &MultiDispatcher{
		Android: fcmDisp,
		IOS:     apnsDisp,
	}, warnings, nil
}

func buildFCMFromConfig(cfg config.Config) (Dispatcher, string, error) {
	projectID := strings.TrimSpace(cfg.FCMProjectID)
	email := strings.TrimSpace(cfg.FCMClientEmail)
	privKey := strings.TrimSpace(cfg.FCMPrivateKey)

	if cfg.FCMServiceAccountFile != "" {
		raw, err := os.ReadFile(cfg.FCMServiceAccountFile)
		if err != nil {
			return nil, "", fmt.Errorf("read fcm service account file: %w", err)
		}
		var sa struct {
			ProjectID   string `json:"project_id"`
			ClientEmail string `json:"client_email"`
			PrivateKey  string `json:"private_key"`
		}
		if err := json.Unmarshal(raw, &sa); err != nil {
			return nil, "", fmt.Errorf("parse fcm service account file: %w", err)
		}
		if projectID == "" {
			projectID = sa.ProjectID
		}
		if email == "" {
			email = sa.ClientEmail
		}
		if privKey == "" {
			privKey = sa.PrivateKey
		}
	}

	if projectID == "" && email == "" && privKey == "" {
		return nil, "fcm_unconfigured_using_silent_fallback", nil
	}
	d, err := NewFCMDispatcher(FCMConfig{
		ProjectID:   projectID,
		ClientEmail: email,
		PrivateKey:  privKey,
	})
	if err != nil {
		return nil, "", err
	}
	return d, "", nil
}

func buildAPNsFromConfig(cfg config.Config) (Dispatcher, string, error) {
	teamID := strings.TrimSpace(cfg.APNsTeamID)
	keyID := strings.TrimSpace(cfg.APNsKeyID)
	bundleID := strings.TrimSpace(cfg.APNsBundleID)
	privKey := strings.TrimSpace(cfg.APNsPrivateKey)

	if privKey == "" && cfg.APNsKeyFile != "" {
		raw, err := os.ReadFile(cfg.APNsKeyFile)
		if err != nil {
			return nil, "", fmt.Errorf("read apns key file: %w", err)
		}
		privKey = string(raw)
	}

	if teamID == "" && keyID == "" && bundleID == "" && privKey == "" {
		return nil, "apns_unconfigured_using_silent_fallback", nil
	}
	d, err := NewAPNsDispatcher(APNsConfig{
		TeamID:      teamID,
		KeyID:       keyID,
		BundleID:    bundleID,
		PrivateKey:  privKey,
		Environment: cfg.APNsEnv,
	})
	if err != nil {
		return nil, "", err
	}
	return d, "", nil
}
