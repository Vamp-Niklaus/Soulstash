package kartoons

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"
)

// PushCloudflare writes the Kartoons tokens onto the Cloudflare proxy.
// The proxy stores them itself, so updating the admin page updates Cloudflare
// without a wrangler command. No-op when KARTOONS_CF_SYNC_URL or
// KARTOONS_CF_SYNC_SECRET is unset.
func PushCloudflare(access, refresh, stremio string) {
	endpoint := strings.TrimSpace(os.Getenv("KARTOONS_CF_SYNC_URL"))
	secret := strings.TrimSpace(os.Getenv("KARTOONS_CF_SYNC_SECRET"))
	if endpoint == "" || secret == "" {
		return
	}

	body, err := json.Marshal(map[string]string{
		"access_token":  access,
		"refresh_token": refresh,
		"stremio_token": stremio,
	})
	if err != nil {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Sync-Secret", secret)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		slog.Warn("[Kartoons] could not save tokens on Cloudflare", slog.String("error", err.Error()))
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		slog.Warn("[Kartoons] Cloudflare token save was rejected", slog.Int("status", resp.StatusCode))
	}
}
