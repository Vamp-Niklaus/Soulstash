package youtube

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const maxSearchPageBytes = 8 << 20
const maxWatchPageBytes = 4 << 20

// Video is the small subset of YouTube search metadata needed by the player
// source matcher.
type Video struct {
	ID              string
	Title           string
	Channel         string
	Seconds         int
	Verified        bool
	HasHDBadge      bool
	Has4KBadge      bool
	MaxQuality      int  // Highest advertised nominal resolution height (e.g., 360, 480, 720, 1080, 2160).
	QualityCount    int  // Number of distinct quality tiers available (e.g., 3 vs 5).
	QualityChecked  bool // True when watch-page metadata was successfully inspected.
	PlayableInEmbed bool
	EmbedChecked    bool
	StatusBlocked   bool // True when status is explicitly ERROR / UNPLAYABLE / LOGIN_REQUIRED.
}

// QualityInfo holds resolution/embeddability metadata only (no stream URLs).
type QualityInfo struct {
	MaxQuality      int
	QualityCount    int
	PlayableInEmbed bool
	EmbedChecked    bool
	StatusBlocked   bool
}

var searchHTTPClient = &http.Client{Timeout: 8 * time.Second}
var watchHTTPClient = &http.Client{Timeout: 5 * time.Second}
var qualityLabelRegex = regexp.MustCompile(`(\d{3,4})p`)

// Search reads YouTube's public search results page. It needs no API key and
// intentionally returns only videos for which YouTube exposes a duration.
func Search(ctx context.Context, query string) ([]Video, error) {
	searchURL := "https://www.youtube.com/results?search_query=" + url.QueryEscape(query)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, searchURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "text/html,application/xhtml+xml")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9,hi;q=0.7")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")

	resp, err := searchHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return nil, fmt.Errorf("YouTube search returned HTTP %d", resp.StatusCode)
	}
	page, err := io.ReadAll(io.LimitReader(resp.Body, maxSearchPageBytes))
	if err != nil {
		return nil, err
	}
	return parseSearchPage(page)
}

// InspectQuality reads only resolution-tier count, max quality height, and
// embeddability status from a YouTube watch page's initial player metadata.
// It never stores or returns media stream URLs.
func InspectQuality(ctx context.Context, videoID string) (QualityInfo, error) {
	videoID = strings.TrimSpace(videoID)
	if videoID == "" {
		return QualityInfo{}, errors.New("empty video id")
	}
	watchURL := "https://www.youtube.com/watch?v=" + url.QueryEscape(videoID)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, watchURL, nil)
	if err != nil {
		return QualityInfo{}, err
	}
	req.Header.Set("Accept", "text/html,application/xhtml+xml")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9,hi;q=0.7")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")

	resp, err := watchHTTPClient.Do(req)
	if err != nil {
		return QualityInfo{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return QualityInfo{}, fmt.Errorf("YouTube watch page returned HTTP %d", resp.StatusCode)
	}
	page, err := io.ReadAll(io.LimitReader(resp.Body, maxWatchPageBytes))
	if err != nil {
		return QualityInfo{}, err
	}
	return parseWatchQuality(page)
}

func parseWatchQuality(page []byte) (QualityInfo, error) {
	marker := strings.Index(string(page), "ytInitialPlayerResponse")
	if marker < 0 {
		return QualityInfo{}, errors.New("missing ytInitialPlayerResponse")
	}
	start := strings.IndexByte(string(page[marker:]), '{')
	if start < 0 {
		return QualityInfo{}, errors.New("malformed ytInitialPlayerResponse")
	}
	start += marker
	end := jsonObjectEnd(page, start)
	if end < 0 {
		return QualityInfo{}, errors.New("incomplete ytInitialPlayerResponse")
	}
	var payload struct {
		PlayabilityStatus struct {
			Status          string `json:"status"`
			PlayableInEmbed *bool  `json:"playableInEmbed"`
		} `json:"playabilityStatus"`
		StreamingData struct {
			Formats []struct {
				QualityLabel string `json:"qualityLabel"`
				Height       int    `json:"height"`
			} `json:"formats"`
			AdaptiveFormats []struct {
				QualityLabel string `json:"qualityLabel"`
				Height       int    `json:"height"`
			} `json:"adaptiveFormats"`
		} `json:"streamingData"`
	}
	if err := json.Unmarshal(page[start:end], &payload); err != nil {
		return QualityInfo{}, fmt.Errorf("decode watch quality metadata: %w", err)
	}
	info := QualityInfo{}
	st := strings.ToUpper(strings.TrimSpace(payload.PlayabilityStatus.Status))
	if st == "ERROR" || st == "UNPLAYABLE" || st == "LOGIN_REQUIRED" || st == "CONTENT_CHECK_REQUIRED" {
		info.StatusBlocked = true
	}
	if payload.PlayabilityStatus.PlayableInEmbed != nil {
		info.EmbedChecked = true
		info.PlayableInEmbed = *payload.PlayabilityStatus.PlayableInEmbed
	}
	seen := make(map[int]struct{})
	addFormat := func(label string, height int) {
		tier := parseQualityTier(label, height)
		if tier <= 0 {
			return
		}
		seen[tier] = struct{}{}
		if tier > info.MaxQuality {
			info.MaxQuality = tier
		}
	}
	for _, f := range payload.StreamingData.Formats {
		addFormat(f.QualityLabel, f.Height)
	}
	for _, f := range payload.StreamingData.AdaptiveFormats {
		addFormat(f.QualityLabel, f.Height)
	}
	info.QualityCount = len(seen)
	return info, nil
}

func parseQualityTier(qualityLabel string, height int) int {
	if qualityLabel != "" {
		if m := qualityLabelRegex.FindStringSubmatch(strings.ToLower(qualityLabel)); len(m) == 2 {
			if n, err := strconv.Atoi(m[1]); err == nil && n > 0 {
				return n
			}
		}
	}
	if height > 0 {
		// Fallback for cropped widescreen uploads lacking a qualityLabel string.
		switch {
		case height >= 1900:
			return 2160
		case height >= 1200:
			return 1440
		case height >= 850:
			return 1080
		case height >= 520:
			return 720
		case height >= 360:
			return 480
		case height >= 240:
			return 360
		case height >= 170:
			return 240
		default:
			return 144
		}
	}
	return 0
}

func parseSearchPage(page []byte) ([]Video, error) {
	marker := strings.Index(string(page), "ytInitialData")
	if marker < 0 {
		return nil, errors.New("YouTube search page did not include initial data")
	}
	start := strings.IndexByte(string(page[marker:]), '{')
	if start < 0 {
		return nil, errors.New("YouTube search page had malformed initial data")
	}
	start += marker
	end := jsonObjectEnd(page, start)
	if end < 0 {
		return nil, errors.New("YouTube search page had incomplete initial data")
	}

	var payload any
	if err := json.Unmarshal(page[start:end], &payload); err != nil {
		return nil, fmt.Errorf("decode YouTube search data: %w", err)
	}
	results := make([]Video, 0, 15)
	seen := make(map[string]struct{})
	collectVideoRenderers(payload, &results, seen)
	return results, nil
}

func jsonObjectEnd(data []byte, start int) int {
	depth := 0
	inString := false
	escaped := false
	for index := start; index < len(data); index++ {
		char := data[index]
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if char == '\\' {
				escaped = true
			} else if char == '"' {
				inString = false
			}
			continue
		}
		switch char {
		case '"':
			inString = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return index + 1
			}
		}
	}
	return -1
}

func collectVideoRenderers(value any, results *[]Video, seen map[string]struct{}) {
	switch typed := value.(type) {
	case map[string]any:
		if raw, ok := typed["videoRenderer"].(map[string]any); ok {
			if video, valid := parseVideoRenderer(raw); valid {
				if _, exists := seen[video.ID]; !exists {
					seen[video.ID] = struct{}{}
					*results = append(*results, video)
				}
			}
		}
		for _, child := range typed {
			collectVideoRenderers(child, results, seen)
		}
	case []any:
		for _, child := range typed {
			collectVideoRenderers(child, results, seen)
		}
	}
}

func parseVideoRenderer(renderer map[string]any) (Video, bool) {
	id, _ := renderer["videoId"].(string)
	title := rendererText(renderer["title"])
	seconds := parseDuration(rendererText(renderer["lengthText"]))
	if id == "" || title == "" || seconds <= 0 || renderer["isLive"] == true {
		return Video{}, false
	}
	hasHD, has4K := rendererQualityBadges(renderer["badges"])
	return Video{
		ID:         id,
		Title:      title,
		Channel:    rendererText(renderer["ownerText"]),
		Seconds:    seconds,
		Verified:   rendererHasVerifiedBadge(renderer["ownerBadges"]),
		HasHDBadge: hasHD,
		Has4KBadge: has4K,
	}, true
}

func rendererQualityBadges(value any) (hasHD, has4K bool) {
	badges, _ := value.([]any)
	for _, raw := range badges {
		badge, _ := raw.(map[string]any)
		renderer, _ := badge["metadataBadgeRenderer"].(map[string]any)
		label := strings.ToUpper(strings.TrimSpace(fmt.Sprint(renderer["label"])))
		switch label {
		case "4K", "8K", "UHD", "2160P":
			has4K = true
			hasHD = true
		case "HD", "FULL HD", "FHD", "1080P", "720P":
			hasHD = true
		}
	}
	return hasHD, has4K
}

func rendererText(value any) string {
	item, ok := value.(map[string]any)
	if !ok {
		return ""
	}
	if text, ok := item["simpleText"].(string); ok {
		return strings.TrimSpace(text)
	}
	runs, _ := item["runs"].([]any)
	parts := make([]string, 0, len(runs))
	for _, raw := range runs {
		run, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if text, ok := run["text"].(string); ok {
			parts = append(parts, text)
		}
	}
	return strings.TrimSpace(strings.Join(parts, ""))
}

func rendererHasVerifiedBadge(value any) bool {
	badges, _ := value.([]any)
	for _, raw := range badges {
		badge, _ := raw.(map[string]any)
		renderer, _ := badge["metadataBadgeRenderer"].(map[string]any)
		if strings.EqualFold(fmt.Sprint(renderer["style"]), "BADGE_STYLE_TYPE_VERIFIED") {
			return true
		}
	}
	return false
}

func parseDuration(value string) int {
	parts := strings.Split(strings.TrimSpace(value), ":")
	if len(parts) < 2 || len(parts) > 3 {
		return 0
	}
	values := make([]int, len(parts))
	for index, part := range parts {
		parsed, err := strconv.Atoi(part)
		if err != nil || parsed < 0 {
			return 0
		}
		values[index] = parsed
	}
	if len(values) == 2 {
		return values[0]*60 + values[1]
	}
	return values[0]*3600 + values[1]*60 + values[2]
}
