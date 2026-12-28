package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	hdplay4uImdbRe      = regexp.MustCompile(`^tt\d{5,12}$`)
	hdplay4uHTTPClient  = &http.Client{Timeout: 5 * time.Second}
	hdplay4uCacheMu     sync.RWMutex
	hdplay4uCache       = map[string]hdplay4uCacheEntry{}
	hdplay4uSeriesMu    sync.RWMutex
	hdplay4uSeriesCache = map[string]hdplay4uSeriesCacheEntry{}
)

const (
	hdplay4uHitTTL  = 30 * time.Minute
	hdplay4uMissTTL = 5 * time.Minute
)

type hdplay4uCacheEntry struct {
	payload   HDPlay4uCheckResponse
	expiresAt time.Time
}

type hdplay4uSeriesCacheEntry struct {
	seasons   map[int][]int
	ok        bool
	expiresAt time.Time
}

type HDPlay4uCheckResponse struct {
	OK               bool          `json:"ok"`
	Available        bool          `json:"available"`
	ImdbID           string        `json:"imdbId"`
	MediaType        string        `json:"mediaType,omitempty"`
	Season           int           `json:"season,omitempty"`
	Episode          int           `json:"episode,omitempty"`
	StreamCount      int           `json:"streamCount"`
	Langs            []string      `json:"langs,omitempty"`
	Qualities        []string      `json:"qualities,omitempty"`
	Watch            string        `json:"watch,omitempty"`
	AvailableSeasons map[int][]int `json:"availableSeasons,omitempty"`
	Cached           bool          `json:"cached,omitempty"`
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

func jsonNumberToInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), true
	case json.Number:
		i, err := n.Int64()
		if err != nil {
			return 0, false
		}
		return int(i), true
	case string:
		i, err := strconv.Atoi(strings.TrimSpace(n))
		if err != nil {
			return 0, false
		}
		return i, true
	default:
		return 0, false
	}
}

func fetchHDPlay4uSeriesSeasons(ctx context.Context, imdbID string) (map[int][]int, bool, bool) {
	now := time.Now()
	hdplay4uSeriesMu.RLock()
	entry, found := hdplay4uSeriesCache[imdbID]
	hdplay4uSeriesMu.RUnlock()
	if found && now.Before(entry.expiresAt) {
		return entry.seasons, entry.ok, true
	}

	endpoint := "https://hdplay4u.net/series/" + url.PathEscape(imdbID) + "?info=1"
	reqCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, false, false
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; Soulstash/5.0)")
	req.Header.Set("Accept", "application/json")

	res, err := hdplay4uHTTPClient.Do(req)
	if err != nil {
		return nil, false, false
	}
	defer res.Body.Close()

	seasons := map[int][]int{}
	ok := false
	if res.StatusCode == http.StatusOK {
		var arr []any
		if err := json.NewDecoder(res.Body).Decode(&arr); err == nil && len(arr) >= 20 {
			if rawSeasons, isSlice := arr[19].([]any); isSlice {
				ok = true
				for _, rawSeason := range rawSeasons {
					sArr, isSeasonSlice := rawSeason.([]any)
					if !isSeasonSlice || len(sArr) < 8 {
						continue
					}
					sNum, sOK := jsonNumberToInt(sArr[0])
					if !sOK || sNum <= 0 {
						continue
					}
					rawEps, isEpsSlice := sArr[7].([]any)
					if !isEpsSlice {
						continue
					}
					eps := make([]int, 0, len(rawEps))
					for _, rawEp := range rawEps {
						eArr, isEpSlice := rawEp.([]any)
						if !isEpSlice || len(eArr) < 1 {
							continue
						}
						if eNum, eOK := jsonNumberToInt(eArr[0]); eOK && eNum > 0 {
							eps = append(eps, eNum)
						}
					}
					if len(eps) > 0 {
						seasons[sNum] = eps
					}
				}
			}
		}
	}

	ttl := hdplay4uMissTTL
	if ok && len(seasons) > 0 {
		ttl = hdplay4uHitTTL
	}
	hdplay4uSeriesMu.Lock()
	hdplay4uSeriesCache[imdbID] = hdplay4uSeriesCacheEntry{
		seasons:   seasons,
		ok:        ok,
		expiresAt: now.Add(ttl),
	}
	hdplay4uSeriesMu.Unlock()

	return seasons, ok, false
}

// CheckHDPlay4u checks server-side (avoiding browser CORS) whether an IMDb ID
// exists on hdplay4u.net with published streams. For series with season/episode
// parameters, it also fetches /series/<imdbId>?info=1 to verify the exact episode exists.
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

	mediaTypeParam := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("mediaType")))
	season, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("season")))
	episode, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("episode")))

	now := time.Now()
	hdplay4uCacheMu.RLock()
	entry, found := hdplay4uCache[imdbID]
	hdplay4uCacheMu.RUnlock()

	var base HDPlay4uCheckResponse
	cachedSearch := false
	if found && now.Before(entry.expiresAt) {
		base = entry.payload
		cachedSearch = true
	} else {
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

		base = HDPlay4uCheckResponse{OK: false, Available: false, ImdbID: imdbID}
		if res.StatusCode == http.StatusOK {
			var parsed hdplay4uSearchPayload
			if err := json.NewDecoder(res.Body).Decode(&parsed); err == nil && parsed.OK {
				base.OK = true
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
						base.Available = true
						base.MediaType = item.MediaType
						base.StreamCount = item.StreamCount
						base.Langs = item.Langs
						base.Qualities = item.Qualities
						base.Watch = item.Watch
						break
					}
				}
			}
		}

		ttl := hdplay4uMissTTL
		if base.Available {
			ttl = hdplay4uHitTTL
		}
		hdplay4uCacheMu.Lock()
		hdplay4uCache[imdbID] = hdplay4uCacheEntry{payload: base, expiresAt: now.Add(ttl)}
		hdplay4uCacheMu.Unlock()
	}

	resp := base
	resp.Cached = cachedSearch
	resp.Season = season
	resp.Episode = episode

	isSeries := strings.EqualFold(base.MediaType, "series") ||
		mediaTypeParam == "tv" ||
		mediaTypeParam == "series"

	if resp.Available && isSeries {
		seasons, seriesOK, seriesCached := fetchHDPlay4uSeriesSeasons(r.Context(), imdbID)
		if seriesCached && cachedSearch {
			resp.Cached = true
		}
		if seriesOK {
			resp.AvailableSeasons = seasons
			if season > 0 && episode > 0 {
				epFound := false
				for _, ep := range seasons[season] {
					if ep == episode {
						epFound = true
						break
					}
				}
				resp.Available = epFound
			}
		}
	}

	maxAge := 60
	if resp.Available {
		maxAge = 300
	}
	w.Header().Set("Cache-Control", fmt.Sprintf("public, max-age=%d", maxAge))
	writeJSON(w, http.StatusOK, resp)
}
