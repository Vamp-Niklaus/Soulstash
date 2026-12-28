package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

var (
	hdplay4uImdbRe     = regexp.MustCompile(`^tt\d{5,12}$`)
	hdplay4uHTTPClient = &http.Client{Timeout: 5 * time.Second}
	hdplay4uCacheMu    sync.RWMutex
	hdplay4uCache      = map[string]hdplay4uCacheEntry{}
)

const (
	hdplay4uHitTTL  = 30 * time.Minute
	hdplay4uMissTTL = 5 * time.Minute
)

type hdplay4uCacheEntry struct {
	payload   HDPlay4uCheckResponse
	expiresAt time.Time
}

type HDPlay4uCheckResponse struct {
	OK          bool     `json:"ok"`
	Available   bool     `json:"available"`
	ImdbID      string   `json:"imdbId"`
	MediaType   string   `json:"mediaType,omitempty"`
	StreamCount int      `json:"streamCount"`
	Langs       []string `json:"langs,omitempty"`
	Qualities   []string `json:"qualities,omitempty"`
	Watch       string   `json:"watch,omitempty"`
	Cached      bool     `json:"cached,omitempty"`
}

type hdplay4uSearchPayload struct {
	OK    bool `json:"ok"`
	Found int  `json:"found"`
	Items []struct {
		ImdbID      string   `json:"imdb_id"`
		Imdb        string   `json:"imdb"`
		MediaType   string   `json:"media_type"`
		Status      string   `json:"status"`
		StreamCount int      `json:"stream_count"`
		Langs       []string `json:"langs"`
		Qualities   []string `json:"qualities"`
		Watch       string   `json:"watch"`
	} `json:"items"`
}

// CheckHDPlay4u checks server-side (avoiding browser CORS) whether an IMDb ID
// exists on hdplay4u.net with published streams.
func (h *ContentHandler) CheckHDPlay4u(w http.ResponseWriter, r *http.Request) {
	imdbID := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("imdbId")))
	if !hdplay4uImdbRe.MatchString(imdbID) {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":        false,
			"available": false,
			"error":     "Invalid imdbId (expected format tt1234567)",
		})
		return
	}

	now := time.Now()
	hdplay4uCacheMu.RLock()
	entry, found := hdplay4uCache[imdbID]
	hdplay4uCacheMu.RUnlock()
	if found && now.Before(entry.expiresAt) {
		resp := entry.payload
		resp.Cached = true
		maxAge := 60
		if resp.Available {
			maxAge = 300
		}
		w.Header().Set("Cache-Control", fmt.Sprintf("public, max-age=%d", maxAge))
		writeJSON(w, http.StatusOK, resp)
		return
	}

	endpoint := "https://hdplay4u.net/api/search.php?q=" + url.QueryEscape(imdbID) + "&per_page=30&page=1"
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		writeJSON(w, http.StatusOK, HDPlay4uCheckResponse{OK: false, Available: false, ImdbID: imdbID})
		return
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; Soulstash/5.0)")
	req.Header.Set("Accept", "application/json")

	res, err := hdplay4uHTTPClient.Do(req)
	if err != nil {
		writeJSON(w, http.StatusOK, HDPlay4uCheckResponse{OK: false, Available: false, ImdbID: imdbID})
		return
	}
	defer res.Body.Close()

	resp := HDPlay4uCheckResponse{OK: false, Available: false, ImdbID: imdbID}
	if res.StatusCode == http.StatusOK {
		var parsed hdplay4uSearchPayload
		if err := json.NewDecoder(res.Body).Decode(&parsed); err == nil && parsed.OK {
			resp.OK = true
			for _, item := range parsed.Items {
				itemImdb := strings.ToLower(strings.TrimSpace(item.ImdbID))
				if itemImdb == "" {
					itemImdb = strings.ToLower(strings.TrimSpace(item.Imdb))
				}
				if itemImdb != imdbID {
					continue
				}
				published := item.Status == "" || strings.EqualFold(item.Status, "published")
				if published && item.StreamCount > 0 {
					resp.Available = true
					resp.MediaType = item.MediaType
					resp.StreamCount = item.StreamCount
					resp.Langs = item.Langs
					resp.Qualities = item.Qualities
					resp.Watch = item.Watch
					break
				}
			}
		}
	}

	ttl := hdplay4uMissTTL
	maxAge := 60
	if resp.Available {
		ttl = hdplay4uHitTTL
		maxAge = 300
	}
	hdplay4uCacheMu.Lock()
	hdplay4uCache[imdbID] = hdplay4uCacheEntry{payload: resp, expiresAt: now.Add(ttl)}
	hdplay4uCacheMu.Unlock()

	w.Header().Set("Cache-Control", fmt.Sprintf("public, max-age=%d", maxAge))
	writeJSON(w, http.StatusOK, resp)
}
