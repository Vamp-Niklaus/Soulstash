package handler

import (
	"context"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"soulstash/internal/platform/mongodb"
	"soulstash/internal/platform/youtube"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const (
	minimumYouTubeMovieSeconds   = 20 * 60
	youtubeMatcherVersion        = 2
	sameLengthToleranceSeconds   = 10
	maxQualityInspectCandidates  = 8
	qualityInspectConcurrency    = 4
)

type youtubeIdentity struct {
	mediaType      string
	title          string
	originalTitle  string
	episodeTitle   string
	year           string
	actors         []string
	runtimeMinutes float64
	seasonNumber   int
	episodeNumber  int
}

type youtubeCandidate struct {
	video     youtube.Video
	baseScore float64
}

func (h *ContentHandler) findFullYouTubeVideo(ctx context.Context, tmdbID, mediaType string, season, episode int) (*youtube.Video, youtubeIdentity) {
	identity, ok := h.loadYouTubeIdentity(ctx, tmdbID, mediaType, season, episode)
	if !ok {
		return nil, identity
	}
	queries := buildYouTubeQueries(identity)
	if len(queries) == 0 {
		return nil, identity
	}

	searchCtx, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()

	// Collect all matching unique candidates across queries so we never lock
	// onto an early 360p upload with "HD" in its title.
	candidateByID := make(map[string]*youtubeCandidate)
	for queryIndex, query := range queries {
		videos, err := youtube.Search(searchCtx, query)
		if err != nil {
			if searchCtx.Err() != nil {
				break
			}
			continue
		}
		for index := range videos {
			video := videos[index]
			if !youtubeVideoMatches(video, identity) {
				continue
			}
			score := scoreYouTubeVideo(video, identity, queryIndex, len(queries))
			if existing, exists := candidateByID[video.ID]; exists {
				if score > existing.baseScore {
					existing.baseScore = score
				}
				continue
			}
			candidateByID[video.ID] = &youtubeCandidate{
				video:     video,
				baseScore: score,
			}
		}
		// Keep querying until we have at least 4 unique candidates or hit query limit.
		if queryIndex >= 1 && len(candidateByID) >= 6 {
			break
		}
	}
	if len(candidateByID) == 0 {
		return nil, identity
	}

	candidates := make([]*youtubeCandidate, 0, len(candidateByID))
	for _, c := range candidateByID {
		candidates = append(candidates, c)
	}

	// Equalize base scores across same-length uploads (within ±10s): they are
	// the same movie/episode, so real quality decides the winner.
	equalizeSameLengthScores(candidates)

	// Sort by equalized base score, then longer duration, and inspect real
	// quality tiers on the top candidates in parallel.
	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].baseScore != candidates[j].baseScore {
			return candidates[i].baseScore > candidates[j].baseScore
		}
		return candidates[i].video.Seconds > candidates[j].video.Seconds
	})
	if len(candidates) > maxQualityInspectCandidates {
		candidates = candidates[:maxQualityInspectCandidates]
	}

	inspectCtx, inspectCancel := context.WithTimeout(ctx, 6*time.Second)
	defer inspectCancel()
	inspectCandidatesQuality(inspectCtx, candidates)

	best := selectBestYouTubeCandidate(candidates)
	if best == nil {
		return nil, identity
	}
	picked := best.video
	return &picked, identity
}

// equalizeSameLengthScores assigns every video in a same-duration cluster
// (±sameLengthToleranceSeconds) the highest baseScore in that cluster.
func equalizeSameLengthScores(candidates []*youtubeCandidate) {
	if len(candidates) <= 1 {
		return
	}
	maxGroupScore := make([]float64, len(candidates))
	for i := range candidates {
		maxScore := candidates[i].baseScore
		for j := range candidates {
			if absInt(candidates[i].video.Seconds-candidates[j].video.Seconds) <= sameLengthToleranceSeconds {
				if candidates[j].baseScore > maxScore {
					maxScore = candidates[j].baseScore
				}
			}
		}
		maxGroupScore[i] = maxScore
	}
	for i := range candidates {
		candidates[i].baseScore = maxGroupScore[i]
	}
}

func inspectCandidatesQuality(ctx context.Context, candidates []*youtubeCandidate) {
	var wg sync.WaitGroup
	sem := make(chan struct{}, qualityInspectConcurrency)
	for _, c := range candidates {
		cand := c
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}
			info, err := youtube.InspectQuality(ctx, cand.video.ID)
			if err != nil {
				return
			}
			cand.video.QualityChecked = true
			cand.video.MaxQuality = info.MaxQuality
			cand.video.QualityCount = info.QualityCount
			cand.video.EmbedChecked = info.EmbedChecked
			cand.video.PlayableInEmbed = info.PlayableInEmbed
			cand.video.StatusBlocked = info.StatusBlocked
		}()
	}
	wg.Wait()
}

func selectBestYouTubeCandidate(candidates []*youtubeCandidate) *youtubeCandidate {
	var best *youtubeCandidate
	for _, c := range candidates {
		// Skip uploads explicitly flagged unplayable or non-embeddable.
		if c.video.StatusBlocked || (c.video.EmbedChecked && !c.video.PlayableInEmbed) {
			continue
		}
		if best == nil || isBetterYouTubeCandidate(c, best) {
			best = c
		}
	}
	// If every candidate failed embeddability check, fall back to the top match anyway.
	if best == nil && len(candidates) > 0 {
		best = candidates[0]
	}
	return best
}

func isBetterYouTubeCandidate(a, b *youtubeCandidate) bool {
	// 1. Base match score (same-length videos already share the max score of their group).
	if a.baseScore != b.baseScore {
		return a.baseScore > b.baseScore
	}
	// 2. Real max resolution from YouTube watch metadata (ignores clickbait "HD" in title).
	aQual := effectiveMaxQuality(a.video)
	bQual := effectiveMaxQuality(b.video)
	if aQual != bQual {
		return aQual > bQual
	}
	// 3. Number of real quality options available (e.g., 5 options beats 3 options).
	if a.video.QualityCount != b.video.QualityCount {
		return a.video.QualityCount > b.video.QualityCount
	}
	// 4. Verified YouTube channel badge as mild tie-breaker.
	if a.video.Verified != b.video.Verified {
		return a.video.Verified
	}
	// 5. Longer runtime.
	return a.video.Seconds > b.video.Seconds
}

func effectiveMaxQuality(video youtube.Video) int {
	if video.QualityChecked && video.MaxQuality > 0 {
		return video.MaxQuality
	}
	// Only fall back to official YouTube badges (NEVER title text "HD") if watch inspection failed.
	if video.Has4KBadge {
		return 2160
	}
	if video.HasHDBadge {
		return 720
	}
	return 0
}

func (h *ContentHandler) loadYouTubeIdentity(ctx context.Context, tmdbID, mediaType string, season, episode int) (youtubeIdentity, bool) {
	identity := youtubeIdentity{mediaType: mediaType, seasonNumber: season, episodeNumber: episode}
	endpoint := "/3/movie/" + tmdbID
	if mediaType == "series" {
		endpoint = "/3/tv/" + tmdbID
	}
	detail, err := h.tmdbClient.Get(ctx, endpoint, map[string]string{"append_to_response": "credits", "language": "en-US"})
	if err != nil || detail == nil {
		return identity, false
	}
	if mediaType == "series" {
		identity.title = firstNonEmptyString(detail, "name", "original_name")
		identity.originalTitle = firstNonEmptyString(detail, "original_name", "name")
		identity.year = firstDateYear(firstNonEmptyString(detail, "first_air_date"))
		identity.runtimeMinutes = firstRuntime(detail["episode_run_time"])
		credits := asContentMap(detail["credits"])
		identity.actors = topYouTubeCast(credits["cast"])

		episodeDetail, episodeErr := h.tmdbClient.Get(ctx,
			fmt.Sprintf("/3/tv/%s/season/%d/episode/%d", tmdbID, season, episode),
			map[string]string{"language": "en-US"},
		)
		if episodeErr == nil && episodeDetail != nil {
			identity.episodeTitle = firstNonEmptyString(episodeDetail, "name", "original_name")
			if runtime := getFloat(episodeDetail["runtime"]); runtime > 0 {
				identity.runtimeMinutes = runtime
			}
		}
	} else {
		identity.title = firstNonEmptyString(detail, "title", "original_title")
		identity.originalTitle = firstNonEmptyString(detail, "original_title", "title")
		identity.year = firstDateYear(firstNonEmptyString(detail, "release_date"))
		identity.runtimeMinutes = getFloat(detail["runtime"])
		credits := asContentMap(detail["credits"])
		identity.actors = topYouTubeCast(credits["cast"])
	}
	return identity, strings.TrimSpace(identity.title) != ""
}

func buildYouTubeQueries(identity youtubeIdentity) []string {
	title := strings.TrimSpace(identity.title)
	if title == "" {
		return nil
	}
	titleYear := strings.TrimSpace(strings.Join([]string{title, identity.year}, " "))
	actorText := strings.Join(identity.actors, " and ")
	queries := make([]string, 0, 5)
	if identity.mediaType == "movie" {
		if actorText != "" {
			queries = append(queries, fmt.Sprintf("%s hindi %s full movie hd 1080", titleYear, actorText))
		} else {
			queries = append(queries, fmt.Sprintf("%s full movie hindi 1080p", titleYear))
		}
		queries = append(queries,
			fmt.Sprintf("%s full movie hindi dubbed", titleYear),
			fmt.Sprintf("%s full movie 1080p", titleYear),
			fmt.Sprintf("%s full movie", titleYear),
			fmt.Sprintf("%s full movie hindi", titleYear),
		)
		if identity.originalTitle != "" && normalizeYouTubeText(identity.originalTitle) != normalizeYouTubeText(title) {
			queries = append(queries, fmt.Sprintf("%s %s full movie hindi hd", identity.originalTitle, identity.year))
		}
	} else {
		seasonEpisode := fmt.Sprintf("S%02dE%02d", identity.seasonNumber, identity.episodeNumber)
		episodeQueryTitle := title
		if identity.episodeTitle != "" {
			episodeQueryTitle += " " + identity.episodeTitle
		}
		queries = append(queries,
			fmt.Sprintf("%s %s hindi dubbed full episode", titleYear, seasonEpisode),
			fmt.Sprintf("%s episode %d hindi dubbed full episode", episodeQueryTitle, identity.episodeNumber),
			fmt.Sprintf("%s season %d episode %d hindi full episode", title, identity.seasonNumber, identity.episodeNumber),
			fmt.Sprintf("%s %s full episode", title, seasonEpisode),
			fmt.Sprintf("%s episode %d full episode", episodeQueryTitle, identity.episodeNumber),
		)
	}
	for index := range queries {
		queries[index] = strings.Join(strings.Fields(queries[index]), " ")
	}
	return queries
}

func firstDateYear(value string) string {
	value = strings.TrimSpace(value)
	if len(value) >= 4 {
		return value[:4]
	}
	return ""
}

func firstRuntime(value any) float64 {
	values, _ := value.([]any)
	for _, item := range values {
		if runtime := getFloat(item); runtime > 0 {
			return runtime
		}
	}
	return 0
}

func topYouTubeCast(value any) []string {
	cast, _ := value.([]any)
	actors := make([]string, 0, 2)
	for _, raw := range cast {
		person, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		name := strings.TrimSpace(fmt.Sprint(person["name"]))
		if name == "" || name == "<nil>" {
			continue
		}
		actors = append(actors, name)
		if len(actors) == 2 {
			break
		}
	}
	return actors
}

func youtubeVideoMatches(video youtube.Video, identity youtubeIdentity) bool {
	if video.Seconds < minimumYouTubeMovieSeconds {
		return false
	}
	if identity.runtimeMinutes > 0 && float64(video.Seconds)/60 < identity.runtimeMinutes*0.75 {
		return false
	}
	if identity.runtimeMinutes > 0 && float64(video.Seconds)/60 > identity.runtimeMinutes*2.5 {
		return false
	}
	if identity.mediaType == "movie" {
		if hasYear, matches := youtubeTitleYearMatch(video.Title, identity.year); hasYear && !matches {
			return false
		}
	}
	title := normalizeYouTubeText(video.Title)
	for _, blocked := range []string{
		"trailer", "teaser", "promo", "clip", "review", "reaction", "recap", "explained",
		"movie scenes", "best scenes", "video song", "jukebox", "short film", "making of",
	} {
		if hasYouTubePhrase(title, blocked) {
			return false
		}
	}
	return youtubeTitleMatch(video.Title, identity.title) || youtubeTitleMatch(video.Title, identity.originalTitle)
}

// scoreYouTubeVideo computes the content-match score WITHOUT trusting "HD"/"1080p"/"4K"
// written in the video title. Real quality is inspected separately and breaks ties
// across all equal-score / same-length candidates.
func scoreYouTubeVideo(video youtube.Video, identity youtubeIdentity, queryIndex, queryCount int) float64 {
	title := normalizeYouTubeText(video.Title)
	score := float64((queryCount - queryIndex) * 4)
	similarity := youtubeTitleSimilarity(video.Title, identity.title)
	if originalSimilarity := youtubeTitleSimilarity(video.Title, identity.originalTitle); originalSimilarity > similarity {
		similarity = originalSimilarity
	}
	score += similarity * 100
	if strings.Contains(title, "hindi dubbed") {
		score += 50
	} else if hasYouTubePhrase(title, "hindi") {
		score += 20
	}
	if hasYouTubePhrase(title, "full movie") || hasYouTubePhrase(title, "full episode") || hasYouTubePhrase(title, "complete movie") {
		score += 10
	}
	for _, actor := range identity.actors {
		if strings.Contains(title, normalizeYouTubeText(actor)) {
			score += 12
		}
	}
	if video.Verified {
		score += 15
	}
	if identity.mediaType == "movie" {
		if hasYear, matches := youtubeTitleYearMatch(video.Title, identity.year); hasYear && matches {
			score += 25
		}
	}
	if identity.runtimeMinutes > 0 {
		difference := absFloat(float64(video.Seconds)/60 - identity.runtimeMinutes)
		score += maxFloat(0, 30-difference)
	} else if video.Seconds >= 3600 {
		score += 25
	} else if video.Seconds >= 1800 {
		score += 12
	}
	return score
}

func youtubeTitleMatch(videoTitle, targetTitle string) bool {
	video := normalizeYouTubeText(videoTitle)
	target := normalizeYouTubeText(targetTitle)
	if target == "" {
		return false
	}
	if strings.Contains(video, target) {
		return true
	}
	words := strings.Fields(target)
	if len(words) == 0 {
		return false
	}
	matched := 0
	for _, word := range words {
		if strings.Contains(video, word) {
			matched++
		}
	}
	return float64(matched)/float64(len(words)) >= 0.5
}

func youtubeTitleSimilarity(videoTitle, targetTitle string) float64 {
	words := strings.Fields(normalizeYouTubeText(targetTitle))
	if len(words) == 0 {
		return 0
	}
	video := normalizeYouTubeText(videoTitle)
	matched := 0
	for _, word := range words {
		if strings.Contains(video, word) {
			matched++
		}
	}
	return float64(matched) / float64(len(words))
}

var youtubeYearPattern = regexp.MustCompile(`\b(?:18|19|20)[0-9]{2}\b`)

func youtubeTitleYearMatch(videoTitle, expectedYear string) (hasYear, matches bool) {
	if expectedYear == "" {
		return false, false
	}
	years := youtubeYearPattern.FindAllString(videoTitle, -1)
	if len(years) == 0 {
		return false, false
	}
	for _, year := range years {
		if year == expectedYear {
			return true, true
		}
	}
	return true, false
}

var nonWordYouTubeChars = regexp.MustCompile(`[^\p{L}\p{N}]+`)

func normalizeYouTubeText(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	return strings.Join(strings.Fields(nonWordYouTubeChars.ReplaceAllString(value, " ")), " ")
}

func hasYouTubePhrase(value, phrase string) bool {
	return strings.Contains(" "+value+" ", " "+normalizeYouTubeText(phrase)+" ")
}

func (h *ContentHandler) persistYouTubeSource(ctx context.Context, tmdbID int64, identity youtubeIdentity, video youtube.Video) {
	if h.db == nil || video.ID == "" {
		return
	}
	now := time.Now()
	url := youtubeWatchURL(video.ID)
	filter := bson.M{"tmdbId": tmdbID, "mediaType": identity.mediaType}
	set := bson.M{"updatedAt": now}
	setOnInsert := bson.M{"createdAt": now, "tmdbId": tmdbID, "mediaType": identity.mediaType}
	if year, err := strconv.Atoi(identity.year); err == nil {
		setOnInsert["year"] = year
	}
	if identity.mediaType == "series" {
		episodeKey := fmt.Sprintf("s%de%d", identity.seasonNumber, identity.episodeNumber)
		prefix := "episodes." + episodeKey + "."
		set[prefix+"sources.youtube"] = bson.A{url}
		set[prefix+"youtubeDurationSeconds"] = video.Seconds
		set[prefix+"youtubeTargetRuntimeMinutes"] = identity.runtimeMinutes
		set[prefix+"youtubeTargetYear"] = identity.year
		set[prefix+"youtubeTitle"] = video.Title
		set[prefix+"youtubeMatcherVersion"] = youtubeMatcherVersion
		set[prefix+"youtubeMaxQuality"] = video.MaxQuality
		set[prefix+"youtubeQualityCount"] = video.QualityCount
		set[prefix+"updatedAt"] = now
		setOnInsert["title"] = identity.title
		setOnInsert["episodes."+episodeKey+".seasonNumber"] = identity.seasonNumber
		setOnInsert["episodes."+episodeKey+".episodeNumber"] = identity.episodeNumber
	} else {
		set["sources.youtube"] = bson.A{url}
		set["youtubeDurationSeconds"] = video.Seconds
		set["youtubeTargetRuntimeMinutes"] = identity.runtimeMinutes
		set["youtubeTargetYear"] = identity.year
		set["youtubeTitle"] = video.Title
		set["youtubeMatcherVersion"] = youtubeMatcherVersion
		set["youtubeMaxQuality"] = video.MaxQuality
		set["youtubeQualityCount"] = video.QualityCount
		setOnInsert["title"] = identity.title
	}
	_, _ = h.db.Collection(mongodb.CollectionPlayerSources).UpdateOne(ctx, filter, bson.M{
		"$set": set, "$setOnInsert": setOnInsert,
	}, options.UpdateOne().SetUpsert(true))
}

func youtubeWatchURL(videoID string) string {
	return "https://www.youtube-nocookie.com/embed/" + url.PathEscape(videoID)
}

func absFloat(value float64) float64 {
	if value < 0 {
		return -value
	}
	return value
}

func absInt(value int) int {
	if value < 0 {
		return -value
	}
	return value
}

func maxFloat(left, right float64) float64 {
	if left > right {
		return left
	}
	return right
}

func isYouTubeFullSource(sourceRecord map[string]any, runtimeMinutes float64, mediaType string) bool {
	if int(getFloat(sourceRecord["youtubeMatcherVersion"])) < youtubeMatcherVersion {
		return false
	}
	seconds := int(getFloat(sourceRecord["youtubeDurationSeconds"]))
	targetRuntime := getFloat(sourceRecord["youtubeTargetRuntimeMinutes"])
	title := fmt.Sprint(sourceRecord["youtubeTitle"])
	targetYearValue, hasTargetYear := sourceRecord["youtubeTargetYear"]
	targetYear := strings.TrimSpace(fmt.Sprint(targetYearValue))
	if !hasTargetYear || targetYear == "<nil>" {
		return false
	}
	if seconds < minimumYouTubeMovieSeconds || title == "<nil>" || hasYouTubePhrase(normalizeYouTubeText(title), "trailer") {
		return false
	}
	if mediaType == "movie" && targetYear != "" {
		if hasYear, matches := youtubeTitleYearMatch(title, targetYear); hasYear && !matches {
			return false
		}
	}
	if targetRuntime > 0 && float64(seconds)/60 < targetRuntime*0.75 {
		return false
	}
	if targetRuntime == 0 && runtimeMinutes > 0 && float64(seconds)/60 < runtimeMinutes*0.75 {
		return false
	}
	return true
}
