package handler

import (
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"soulstash/internal/middleware"
	"soulstash/internal/platform/mongodb"
	"soulstash/internal/platform/tmdb"
	"soulstash/internal/repository"
	"soulstash/internal/service"

	"github.com/go-chi/chi/v5"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// ContentHandler serves the content endpoints that need the backend: ratings (MongoDB +
// OMDb), user search, curated / Letterboxd / TMDB collections, player sources and the
// adult filter configuration. Plain TMDB browsing (home, feeds, discover, search, detail
// pages, credits, similar, people) is done by the SPA through the TMDB proxy.
type ContentHandler struct {
	tmdbClient      tmdb.Client
	ratingsSvc      service.RatingsService
	adultEngine     *service.AdultDecisionEngine
	userRepo        repository.UserRepository
	jwtSecret       string
	watchmodeAPIKey string
	db              *mongo.Database
}

func (h *ContentHandler) SetDatabase(db *mongo.Database) {
	h.db = db
	setGlobalLetterboxdDB(db)
}

func NewContentHandler(
	tmdbClient tmdb.Client,
	ratingsSvc service.RatingsService,
	adultEngine *service.AdultDecisionEngine,
	userRepo repository.UserRepository,
	jwtSecret string,
	watchmodeAPIKey ...string,
) *ContentHandler {
	watchmodeKey := ""
	if len(watchmodeAPIKey) > 0 {
		watchmodeKey = strings.TrimSpace(watchmodeAPIKey[0])
	}
	handler := &ContentHandler{
		tmdbClient:      tmdbClient,
		ratingsSvc:      ratingsSvc,
		adultEngine:     adultEngine,
		userRepo:        userRepo,
		jwtSecret:       jwtSecret,
		watchmodeAPIKey: watchmodeKey,
	}
	setGlobalLetterboxdContentHandler(handler)
	return handler
}

func (h *ContentHandler) RegisterRoutes(r chi.Router) {
	r.Group(func(cr chi.Router) {
		// OptionalAuth on all content routes
		cr.Use(middleware.OptionalAuth(h.jwtSecret))

		// Adult filter tree and keywords used by the SPA's client-side filter
		cr.Get("/content-filter", h.GetContentFilter)

		cr.Get("/imdb/person/{personId}/filmography", h.GetPersonFilmography)

		// Ratings
		cr.Get("/ratings", h.QueryRatings)
		cr.Get("/ratings/{mediaType}/{tmdbID}", h.GetSingleRating)
		cr.Get("/ratings/stats/counters", h.GetRatingCounters)
		cr.Post("/ratings/imdb/enrich", h.BatchEnrichImdb)

		// Search (users only; TMDB search runs in the SPA) and collections
		cr.Get("/search", h.Search)
		cr.Get("/search/users", h.SearchUsers)
		cr.Get("/search/collections", h.SearchTMDBCollections)
		cr.Get("/tmdb-collections", h.GetStoredTMDBCollections)
		cr.Get("/tmdb-collections/featured", h.GetFeaturedTMDBCollections)
		cr.Get("/collections/letterboxd", h.GetLetterboxdCollections)
		cr.Get("/letterboxd-collections", h.GetLetterboxdCollections)
		cr.Get("/letterboxd-collection/{slug}", h.GetLetterboxdCollection)
		cr.Post("/collections/letterboxd/import", h.ImportCustomLetterboxd)

		// Player sources & embed
		cr.Get("/player/sources", h.GetPlayerSources)
		cr.Get("/player/fallback", h.GetPlayerFallback)
		cr.Get("/player/hdplay4u-check", h.CheckHDPlay4u)
		cr.Get("/scrape-embed", h.ScrapeEmbed)
	})
}

// GetContentFilter returns the admin-configured adult decision tree and keywords.
func (h *ContentHandler) GetContentFilter(w http.ResponseWriter, r *http.Request) {
	tree := service.GetDefaultTree()
	keywords := service.GetDefaultKeywords()
	if h.adultEngine != nil {
		tree = h.adultEngine.GetTree()
		keywords = h.adultEngine.GetKeywords()
	}
	w.Header().Set("Cache-Control", "public, max-age=300")
	writeJSON(w, http.StatusOK, map[string]any{"tree": tree, "keywords": keywords})
}

// Search serves user search (type=users). Movie, series and people search moved to the SPA.
func (h *ContentHandler) Search(w http.ResponseWriter, r *http.Request) {
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	if query == "" {
		query = strings.TrimSpace(r.URL.Query().Get("query"))
	}
	limit := min(parsePositiveInt(r.URL.Query().Get("limit"), 20), 100)
	page := parsePositiveInt(r.URL.Query().Get("page"), 1)
	if !strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("type")), "users") {
		writeError(w, http.StatusGone, "Content search runs in the app now; only type=users is served here")
		return
	}
	h.searchUsersResponse(w, r, query, limit, page)
}

func (h *ContentHandler) GetPersonFilmography(w http.ResponseWriter, r *http.Request) {
	personID := chi.URLParam(r, "personId")
	if !regexp.MustCompile(`^nm\d+$`).MatchString(personID) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid IMDb person ID"})
		return
	}
	items, err := scrapeIMDbFilmography(r, personID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{
			"error": "Failed to scrape IMDB filmography", "details": err.Error(),
		})
		return
	}
	writeJSON(w, http.StatusOK, items)
}

type htmlListItem struct {
	start int
	end   int
}

var (
	imdbTitleAnchorRE = regexp.MustCompile(`(?is)<a\b[^>]*href=["']((?:https?://(?:www\.)?imdb\.com)?/title/(tt\d+)/?[^"']*)["'][^>]*>(.*?)</a>`)
	htmlTagRE         = regexp.MustCompile(`(?is)<[^>]+>`)
	htmlListTokenRE   = regexp.MustCompile(`(?is)<li\b[^>]*>|</li\s*>`)
	htmlYearRE        = regexp.MustCompile(`\b(?:19|20)\d{2}\b`)
	imdbRatingRE      = regexp.MustCompile(`(?is)class=["'][^"']*ipc-rating-star--rating[^"']*["'][^>]*>(.*?)</`)
	floatRE           = regexp.MustCompile(`\d+(?:\.\d+)?`)
)

func scrapeIMDbFilmography(r *http.Request, personID string) ([]map[string]any, error) {
	request, err := http.NewRequestWithContext(r.Context(), http.MethodGet, "https://www.imdb.com/name/"+personID+"/", nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36")
	request.Header.Set("Accept-Language", "en-US,en;q=0.9")
	response, err := (&http.Client{Timeout: 30 * time.Second}).Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return nil, fmt.Errorf("IMDb returned HTTP %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 12<<20))
	if err != nil {
		return nil, err
	}
	return parseIMDbFilmography(string(body)), nil
}

func parseIMDbFilmography(document string) []map[string]any {
	containers := make([]htmlListItem, 0)
	stack := make([]htmlListItem, 0)
	for _, token := range htmlListTokenRE.FindAllStringIndex(document, -1) {
		tag := strings.ToLower(document[token[0]:token[1]])
		if strings.HasPrefix(tag, "</li") {
			if len(stack) == 0 {
				continue
			}
			item := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			item.end = token[1]
			openingEnd := strings.IndexByte(document[item.start:item.end], '>')
			if openingEnd >= 0 {
				opening := strings.ToLower(document[item.start : item.start+openingEnd+1])
				if strings.Contains(opening, "ipc-metadata-list-summary-item") && strings.Contains(opening, "data-testid") {
					containers = append(containers, item)
				}
			}
			continue
		}
		stack = append(stack, htmlListItem{start: token[0]})
	}

	items := make([]map[string]any, 0)
	for _, anchor := range imdbTitleAnchorRE.FindAllStringSubmatchIndex(document, -1) {
		if len(anchor) < 8 {
			continue
		}
		title := normalizeIMDbText(document[anchor[6]:anchor[7]])
		imdbID := document[anchor[4]:anchor[5]]
		if title == "" {
			continue
		}
		var fragment string
		for _, container := range containers {
			if anchor[0] >= container.start && anchor[0] < container.end {
				fragment = document[container.start:container.end]
				break
			}
		}
		if fragment == "" {
			continue
		}

		item := map[string]any{"title": title, "year": nil, "imdb_rating": nil, "imdb_id": imdbID}
		plain := normalizeIMDbText(fragment)
		if year := htmlYearRE.FindString(plain); year != "" {
			if value, err := strconv.Atoi(year); err == nil {
				item["year"] = value
			}
		}
		if ratingMatch := imdbRatingRE.FindStringSubmatch(fragment); len(ratingMatch) > 1 {
			if rating := floatRE.FindString(normalizeIMDbText(ratingMatch[1])); rating != "" {
				if value, err := strconv.ParseFloat(rating, 64); err == nil {
					item["imdb_rating"] = value
				}
			}
		}
		items = append(items, item)
	}
	return items
}

func normalizeIMDbText(value string) string {
	value = html.UnescapeString(htmlTagRE.ReplaceAllString(value, " "))
	return strings.Join(strings.Fields(value), " ")
}

func (h *ContentHandler) QueryRatings(w http.ResponseWriter, r *http.Request) {
	limit, err := strconv.Atoi(r.URL.Query().Get("limit"))
	if err != nil || limit == 0 {
		limit = 5000
	}
	if limit < 1 {
		limit = 1
	}
	if limit > 10000 {
		limit = 10000
	}
	items, err := h.ratingsSvc.ListRatings(r.Context(), r.URL.Query().Get("mediaType"), limit)
	if err != nil {
		handleServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *ContentHandler) GetSingleRating(w http.ResponseWriter, r *http.Request) {
	mediaType := chi.URLParam(r, "mediaType")
	tmdbID, _ := strconv.Atoi(chi.URLParam(r, "tmdbID"))
	rating, err := h.ratingsSvc.GetStoredRating(r.Context(), tmdbID, mediaType)
	if err != nil {
		handleServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rating)
}

func (h *ContentHandler) GetRatingCounters(w http.ResponseWriter, r *http.Request) {
	counters, err := h.ratingsSvc.GetCounters(r.Context())
	if err != nil {
		handleServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, counters)
}

func (h *ContentHandler) BatchEnrichImdb(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "Items required")
		return
	}

	enriched := h.ratingsSvc.BatchEnrich(r.Context(), body.Items)
	writeJSON(w, http.StatusOK, map[string]any{"items": enriched})
}

func (h *ContentHandler) SearchUsers(w http.ResponseWriter, r *http.Request) {
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	h.searchUsersResponse(w, r, query, parsePositiveInt(r.URL.Query().Get("limit"), 12), 1)
}

func (h *ContentHandler) searchUsersResponse(w http.ResponseWriter, r *http.Request, query string, limit, page int) {
	if len([]rune(query)) < 2 || h.userRepo == nil {
		writeJSON(w, http.StatusOK, map[string]any{"query": query, "results": []any{}, "page": page, "hasMore": false})
		return
	}
	users, err := h.userRepo.FindAllUsers(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to search users")
		return
	}
	lower := strings.ToLower(query)
	matches := make([]map[string]any, 0)
	for _, user := range users {
		if strings.Contains(strings.ToLower(user.Username), lower) || strings.Contains(strings.ToLower(user.FullName), lower) {
			id := user.ID.Hex()
			name := user.FullName
			if name == "" {
				name = user.Username
			}
			matches = append(matches, map[string]any{
				"id": id, "_id": id, "media_type": "User", "title": user.Username,
				"name": name, "username": user.Username, "poster_path": nullString(user.Avatar),
				"profile_path": nullString(user.Avatar), "fullName": user.FullName, "bio": user.Bio,
			})
			if len(matches) >= limit {
				break
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"query": query, "results": matches, "page": page, "hasMore": false})
}

func parsePositiveInt(raw string, fallback int) int {
	value, err := strconv.Atoi(raw)
	if err != nil || value < 1 {
		return fallback
	}
	return value
}

func (h *ContentHandler) searchAdminMode(r *http.Request) int {
	claims := middleware.GetUserFromContext(r.Context())
	if claims == nil || h.userRepo == nil {
		return 0
	}
	user, err := h.userRepo.FindByID(r.Context(), claims.UserID)
	if err != nil || user == nil || !user.Admin {
		return 0
	}
	mode := user.AdminMode
	if mode == 0 && user.ShowAdult {
		mode = 1
	}
	if mode < 0 || mode > 2 {
		return 0
	}
	return mode
}

func searchItemVisible(item map[string]any, adminMode int, adultEngine *service.AdultDecisionEngine) bool {
	if adminMode == 1 {
		return true
	}
	if adminMode == 2 {
		if item["_isAdultDiscover"] == true || item["adult"] == true {
			return true
		}
		if adultEngine != nil {
			return adultEngine.HasAdultKeywords(item)
		}
		return item["adult"] == true
	}
	if adultEngine != nil {
		return !adultEngine.Evaluate(item)
	}
	return item["adult"] != true
}

func nullString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func (h *ContentHandler) GetPlayerSources(w http.ResponseWriter, r *http.Request) {
	tmdbID := strings.TrimSpace(r.URL.Query().Get("tmdbId"))
	parsedID, err := strconv.ParseInt(tmdbID, 10, 64)
	if err != nil || parsedID <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "tmdbId is required."})
		return
	}
	mediaType := "series"
	if strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("mediaType")), "movie") {
		mediaType = "movie"
	}
	season, episode := 0, 0
	if mediaType == "series" {
		season = parsePositiveInt(r.URL.Query().Get("seasonNumber"), 1)
		episode = parsePositiveInt(r.URL.Query().Get("episodeNumber"), 1)
	}

	var record map[string]any
	if h.db != nil {
		var stored bson.M
		if err := h.db.Collection(mongodb.CollectionPlayerSources).FindOne(r.Context(), bson.M{
			"tmdbId": parsedID, "mediaType": mediaType,
		}).Decode(&stored); err == nil {
			record = map[string]any(stored)
		}
	}

	sourceRecord := record
	if mediaType == "series" {
		episodes := asContentMap(record["episodes"])
		if episodeRecord := asContentMap(episodes[fmt.Sprintf("s%de%d", season, episode)]); episodeRecord != nil {
			sourceRecord = episodeRecord
		}
	}
	providerMap := asContentMap(sourceRecord["sources"])
	sources := make([]map[string]any, 0)
	knownProviders := map[string]struct{}{}
	preferredProviders := []string{"smwh", "rpmshre", "upnshr", "strmp2", "flls"}
	for index, key := range preferredProviders {
		knownProviders[key] = struct{}{}
		urls := sanitizePlayerProviderURLs(providerMap[key])
		if len(urls) == 0 {
			continue
		}
		sources = append(sources, map[string]any{
			"id": key, "key": key, "label": fmt.Sprintf("H%d", index+1),
			"urls": urls, "url": urls[0], "embeddable": true,
		})
	}

	var youtubeURL string
	if urls := sanitizePlayerProviderURLs(providerMap["youtube"]); len(urls) > 0 && isYouTubeFullSource(sourceRecord, 0, mediaType) {
		youtubeURL = urls[0]
	}
	knownProviders["youtube"] = struct{}{}
	if youtubeURL == "" {
		if video, identity := h.findFullYouTubeVideo(r.Context(), tmdbID, mediaType, season, episode); video != nil {
			youtubeURL = youtubeWatchURL(video.ID)
			if sourceRecord == nil {
				sourceRecord = make(map[string]any)
			}
			sourceRecord["youtubeDurationSeconds"] = video.Seconds
			sourceRecord["youtubeTargetRuntimeMinutes"] = identity.runtimeMinutes
			sourceRecord["youtubeTargetYear"] = identity.year
			sourceRecord["youtubeTitle"] = video.Title
			sourceRecord["updatedAt"] = time.Now()
			h.persistYouTubeSource(r.Context(), parsedID, identity, *video)
		}
	}
	if youtubeURL == "" {
		endpoints := make([]string, 0, 3)
		if mediaType == "series" {
			endpoints = append(endpoints, fmt.Sprintf("/3/tv/%s/season/%d/episode/%d/videos", tmdbID, season, episode))
			if season != 1 || episode != 1 {
				endpoints = append(endpoints, fmt.Sprintf("/3/tv/%s/season/1/episode/1/videos", tmdbID))
			}
			endpoints = append(endpoints, fmt.Sprintf("/3/tv/%s/videos", tmdbID))
		} else {
			endpoints = append(endpoints, fmt.Sprintf("/3/movie/%s/videos", tmdbID))
		}
		var trailerKey string
		for _, endpoint := range endpoints {
			raw, err := h.tmdbClient.GetRaw(r.Context(), endpoint, nil)
			if err != nil {
				continue
			}
			var vidResp struct {
				Results []struct {
					Key  string `json:"key"`
					Site string `json:"site"`
					Type string `json:"type"`
				} `json:"results"`
			}
			if json.Unmarshal(raw, &vidResp) != nil {
				continue
			}
			for _, preferredType := range []string{"Trailer", "Teaser", "Clip", ""} {
				for _, video := range vidResp.Results {
					if video.Site == "YouTube" && video.Key != "" && (preferredType == "" || video.Type == preferredType) {
						trailerKey = video.Key
						break
					}
				}
				if trailerKey != "" {
					break
				}
			}
			if trailerKey != "" {
				break
			}
		}
		if trailerKey != "" {
			youtubeURL = fmt.Sprintf("https://www.youtube-nocookie.com/embed/%s", trailerKey)
		}
	}
	if youtubeURL != "" {
		sources = append(sources, map[string]any{
			"id": "youtube", "key": "youtube", "label": "YouTube",
			"url": youtubeURL, "urls": []string{youtubeURL}, "embeddable": true,
		})
	}

	dynamicKeys := make([]string, 0, len(providerMap))
	for key := range providerMap {
		if _, exists := knownProviders[key]; !exists {
			dynamicKeys = append(dynamicKeys, key)
		}
	}
	sort.Strings(dynamicKeys)
	for _, key := range dynamicKeys {
		urls := sanitizePlayerProviderURLs(providerMap[key])
		if len(urls) > 0 {
			sources = append(sources, map[string]any{
				"id": key, "key": key, "label": key, "urls": urls, "url": urls[0], "embeddable": true,
			})
		}
	}

	downloads := contentStringList(sourceRecord["downloads"])
	searchKey, _ := record["searchKey"].(string)
	imdbID := strings.TrimSpace(r.URL.Query().Get("imdbId"))
	if imdbID == "" {
		imdbID, _ = record["imdbId"].(string)
	}
	updatedAt := sourceRecord["updatedAt"]
	if updatedAt == nil {
		updatedAt = record["updatedAt"]
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"searchKey": searchKey, "tmdbId": parsedID, "imdbId": imdbID, "mediaType": mediaType,
		"seasonNumber": nullablePlayerNumber(season), "episodeNumber": nullablePlayerNumber(episode),
		"updatedAt": updatedAt, "scraping": false, "notAvailable": record["notAvailable"] == true,
		"downloads": downloads, "sources": sources,
	})
}

func asContentMap(value any) map[string]any {
	switch typed := value.(type) {
	case map[string]any:
		return typed
	case bson.M:
		return map[string]any(typed)
	default:
		return map[string]any{}
	}
}

func contentStringList(value any) []string {
	var values []any
	switch typed := value.(type) {
	case []any:
		values = typed
	case bson.A:
		values = []any(typed)
	case []string:
		return typed
	default:
		return []string{}
	}
	result := make([]string, 0, len(values))
	for _, value := range values {
		if text, ok := value.(string); ok && strings.TrimSpace(text) != "" {
			result = append(result, strings.TrimSpace(text))
		}
	}
	return result
}

func sanitizePlayerProviderURLs(value any) []string {
	urls := contentStringList(value)
	if text, ok := value.(string); ok && strings.TrimSpace(text) != "" {
		urls = []string{strings.TrimSpace(text)}
	}
	result := make([]string, 0, len(urls))
	seen := make(map[string]struct{})
	for _, raw := range urls {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			continue
		}
		path := strings.ToLower(parsed.EscapedPath())
		if !regexp.MustCompile(`/((e|embed|v|svid|evid|file|files)/)`).MatchString(path) && !strings.HasSuffix(path, ".html") && parsed.RawQuery == "" && parsed.Fragment == "" {
			continue
		}
		if _, exists := seen[raw]; exists {
			continue
		}
		seen[raw] = struct{}{}
		result = append(result, raw)
	}
	return result
}

func nullablePlayerNumber(value int) any {
	if value <= 0 {
		return nil
	}
	return value
}

func (h *ContentHandler) GetPlayerFallback(w http.ResponseWriter, r *http.Request) {
	mediaType := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("mediaType")))
	tmdbID, parseErr := strconv.ParseInt(strings.TrimSpace(r.URL.Query().Get("tmdbId")), 10, 64)
	if (mediaType != "movie" && mediaType != "series") || parseErr != nil || tmdbID <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "mediaType and tmdbId are required."})
		return
	}
	if h.watchmodeAPIKey == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "Watchmode fallback is not configured."})
		return
	}
	result, err := h.resolveWatchmodeFallback(r, tmdbID, strings.TrimSpace(r.URL.Query().Get("imdbId")), mediaType)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to resolve player fallback", "details": err.Error()})
		return
	}
	if result == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "No Watchmode fallback found for this title."})
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (h *ContentHandler) ScrapeEmbed(w http.ResponseWriter, r *http.Request) {
	target, err := url.Parse(strings.TrimSpace(r.URL.Query().Get("url")))
	if err != nil || target == nil || target.Hostname() == "" || target.User != nil || (target.Scheme != "http" && target.Scheme != "https") {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Missing or invalid url"})
		return
	}
	host := strings.ToLower(strings.TrimSuffix(target.Hostname(), "."))
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid url"})
		return
	}
	if ip := net.ParseIP(host); ip != nil && (ip.IsPrivate() || ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast()) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid url"})
		return
	}
	request, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target.String(), nil)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid url"})
		return
	}
	request.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
	response, err := (&http.Client{Timeout: 15 * time.Second}).Do(request)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Failed to fetch"})
		return
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		writeJSON(w, response.StatusCode, map[string]string{"error": "Failed to fetch"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 5<<20))
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Failed to fetch"})
		return
	}
	iframeRE := regexp.MustCompile(`(?is)<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["']`)
	match := iframeRE.FindSubmatch(body)
	if len(match) < 2 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Embed not found on page"})
		return
	}
	embed, err := url.Parse(html.UnescapeString(strings.TrimSpace(string(match[1]))))
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Embed not found on page"})
		return
	}
	http.Redirect(w, r, target.ResolveReference(embed).String(), http.StatusFound)
}

func (h *ContentHandler) resolveWatchmodeFallback(r *http.Request, tmdbID int64, imdbID, mediaType string) (map[string]any, error) {
	searchValues := []string{imdbID, strconv.FormatInt(tmdbID, 10)}
	var titleID any
	for _, searchValue := range searchValues {
		if searchValue == "" {
			continue
		}
		endpoint := "https://api.watchmode.com/v1/search/?" + watchmodeQuery(h.watchmodeAPIKey, searchValue, "")
		payload, status, err := fetchWatchmodeJSON(r, endpoint)
		if err != nil {
			return nil, err
		}
		if status < 200 || status >= 300 {
			continue
		}
		results, _ := payload["title_results"].([]any)
		var firstTyped any
		for _, raw := range results {
			item, ok := raw.(map[string]any)
			if !ok || !watchmodeTypeMatches(item, mediaType) || item["id"] == nil {
				continue
			}
			if firstTyped == nil {
				firstTyped = item["id"]
			}
			itemTMDB := fmt.Sprint(item["tmdb_id"])
			if itemTMDB == "<nil>" {
				itemTMDB = fmt.Sprint(item["tmdbid"])
			}
			itemIMDB := strings.TrimSpace(fmt.Sprint(item["imdb_id"]))
			if (itemTMDB == strconv.FormatInt(tmdbID, 10)) || (imdbID != "" && itemIMDB == imdbID) {
				titleID = item["id"]
				break
			}
		}
		if titleID == nil {
			titleID = firstTyped
		}
		if titleID != nil {
			break
		}
	}
	if titleID == nil {
		return nil, nil
	}

	for _, region := range []string{"IN", "US", "GB", "CA", ""} {
		endpoint := "https://api.watchmode.com/v1/title/" + url.PathEscape(fmt.Sprint(titleID)) + "/sources/?" + watchmodeQuery(h.watchmodeAPIKey, "", region)
		payload, status, err := fetchWatchmodeArray(r, endpoint)
		if err != nil {
			return nil, err
		}
		if status < 200 || status >= 300 {
			continue
		}
		candidates := make([]map[string]any, 0)
		for _, source := range payload {
			candidate, ok := source.(map[string]any)
			if !ok {
				continue
			}
			candidateURL := firstNonEmptyString(candidate, "web_url", "url", "link", "deep_link", "ios_url", "android_url")
			if candidateURL == "" {
				continue
			}
			candidate["resolved_url"] = candidateURL
			candidates = append(candidates, candidate)
		}
		sort.SliceStable(candidates, func(i, j int) bool {
			return watchmodeSourceRank(candidates[i]["type"]) < watchmodeSourceRank(candidates[j]["type"])
		})
		if len(candidates) == 0 {
			continue
		}
		best := candidates[0]
		label := firstNonEmptyString(best, "name", "source_name")
		if label == "" {
			label = "Watchmode"
		}
		return map[string]any{
			"url": best["resolved_url"], "label": label, "embeddable": false,
			"message": "Watchmode fallback loaded.",
		}, nil
	}
	return nil, nil
}

func watchmodeQuery(apiKey, searchValue, region string) string {
	values := url.Values{"apiKey": []string{apiKey}}
	if searchValue != "" {
		values.Set("search_value", searchValue)
		values.Set("search_type", "2")
	}
	if region != "" {
		values.Set("regions", region)
	}
	return values.Encode()
}

func fetchWatchmodeJSON(r *http.Request, endpoint string) (map[string]any, int, error) {
	body, status, err := fetchWatchmode(r, endpoint)
	if err != nil || status < 200 || status >= 300 {
		return nil, status, err
	}
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, status, err
	}
	return payload, status, nil
}

func fetchWatchmodeArray(r *http.Request, endpoint string) ([]any, int, error) {
	body, status, err := fetchWatchmode(r, endpoint)
	if err != nil || status < 200 || status >= 300 {
		return nil, status, err
	}
	var payload []any
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, status, err
	}
	return payload, status, nil
}

func fetchWatchmode(r *http.Request, endpoint string) ([]byte, int, error) {
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		request, err := http.NewRequestWithContext(r.Context(), http.MethodGet, endpoint, nil)
		if err != nil {
			return nil, 0, err
		}
		request.Header.Set("Accept", "application/json")
		response, err := (&http.Client{Timeout: 12 * time.Second}).Do(request)
		if err == nil {
			body, readErr := io.ReadAll(io.LimitReader(response.Body, 5<<20))
			response.Body.Close()
			if readErr != nil {
				lastErr = readErr
			} else {
				return body, response.StatusCode, nil
			}
		} else {
			lastErr = err
		}
		if attempt == 0 {
			select {
			case <-r.Context().Done():
				return nil, 0, r.Context().Err()
			case <-time.After(500 * time.Millisecond):
			}
		}
	}
	return nil, 0, lastErr
}

func watchmodeTypeMatches(item map[string]any, mediaType string) bool {
	value := strings.ToLower(strings.TrimSpace(fmt.Sprint(item["type"])))
	if value == "<nil>" || value == "" {
		value = strings.ToLower(strings.TrimSpace(fmt.Sprint(item["media_type"])))
	}
	if mediaType == "movie" {
		return value == "movie"
	}
	return value == "tv_series" || value == "series" || value == "tv"
}

func watchmodeSourceRank(raw any) int {
	switch strings.ToLower(strings.TrimSpace(fmt.Sprint(raw))) {
	case "sub":
		return 0
	case "free":
		return 1
	case "buy":
		return 3
	case "rent":
		return 4
	default:
		return 2
	}
}

func firstNonEmptyString(value map[string]any, keys ...string) string {
	for _, key := range keys {
		if raw, ok := value[key].(string); ok && strings.TrimSpace(raw) != "" {
			return strings.TrimSpace(raw)
		}
	}
	return ""
}

func getFloat(v any) float64 {
	switch val := v.(type) {
	case float64:
		return val
	case float32:
		return float64(val)
	case int:
		return float64(val)
	case int32:
		return float64(val)
	case int64:
		return float64(val)
	default:
		return 0
	}
}
