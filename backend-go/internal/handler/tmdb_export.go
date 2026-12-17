package handler

import (
	"bufio"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"soulstash/internal/platform/mongodb"
	"soulstash/internal/service"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// TMDB publishes a full collection id file once a day. The name is yesterday's
// date, because today's file is not ready until the day has finished.
// http://files.tmdb.org/p/exports/collection_ids_MM_DD_YYYY.json.gz

const (
	tmdbExportStateID = "collection_ids"
	tmdbMarkBatch     = 3
)

var (
	exportMu      sync.Mutex
	exportRunning bool
	exportDB      *mongo.Database
	exportLog     *slog.Logger
	exportHTTP    = &http.Client{Timeout: 3 * time.Minute}
	exportIndex   sync.Once
)

type collectionExportLine struct {
	ID   int    `json:"id"`
	Name string `json:"name"`
}

// ConfigureTMDBExport remembers the database used by the daily import.
func ConfigureTMDBExport(db *mongo.Database, logger *slog.Logger) {
	exportMu.Lock()
	exportDB = db
	exportLog = logger
	exportMu.Unlock()
}

// KickTMDBCollectionImport starts yesterday's import when it has not already
// run. Health checks call this and return immediately.
func KickTMDBCollectionImport() {
	exportMu.Lock()
	if exportDB == nil || exportRunning {
		exportMu.Unlock()
		return
	}
	exportRunning = true
	db := exportDB
	logger := exportLog
	exportMu.Unlock()

	go func() {
		defer func() {
			exportMu.Lock()
			exportRunning = false
			exportMu.Unlock()
		}()
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
		defer cancel()
		if err := importYesterdayCollections(ctx, db, logger, time.Now().UTC()); err != nil && logger != nil {
			logger.Warn("tmdb collection import skipped", slog.String("error", err.Error()))
		}
	}()
}

func exportDateStamp(day time.Time) string {
	return day.UTC().Format("01_02_2006")
}

func parseCollectionExportLine(line string) (collectionExportLine, bool) {
	line = strings.TrimSpace(line)
	if line == "" {
		return collectionExportLine{}, false
	}
	var row collectionExportLine
	if err := json.Unmarshal([]byte(line), &row); err != nil || row.ID <= 0 || strings.TrimSpace(row.Name) == "" {
		return collectionExportLine{}, false
	}
	row.Name = strings.TrimSpace(row.Name)
	return row, true
}

func importYesterdayCollections(ctx context.Context, db *mongo.Database, logger *slog.Logger, now time.Time) error {
	if db == nil {
		return nil
	}
	stamp := exportDateStamp(now.AddDate(0, 0, -1))
	stateCol := db.Collection(mongodb.CollectionTMDBExportLog)
	var state struct {
		LastDate string `bson:"lastDate"`
	}
	err := stateCol.FindOne(ctx, bson.M{"_id": tmdbExportStateID}).Decode(&state)
	if err == nil && state.LastDate == stamp {
		return nil
	}
	if err != nil && !errors.Is(err, mongo.ErrNoDocuments) {
		return err
	}

	body, err := downloadCollectionExport(ctx, stamp)
	if err != nil && strings.Contains(err.Error(), "404") {
		older := exportDateStamp(now.AddDate(0, 0, -2))
		if state.LastDate == older {
			return nil
		}
		stamp = older
		body, err = downloadCollectionExport(ctx, stamp)
	}
	if err != nil {
		_, _ = stateCol.UpdateOne(ctx,
			bson.M{"_id": tmdbExportStateID},
			bson.M{"$set": bson.M{"lastError": err.Error(), "lastTriedAt": time.Now().UTC()}},
			options.UpdateOne().SetUpsert(true),
		)
		return err
	}
	defer body.Close()

	added, err := insertNewCollections(ctx, db, body)
	if err != nil {
		return err
	}
	_, err = stateCol.UpdateOne(ctx,
		bson.M{"_id": tmdbExportStateID},
		bson.M{"$set": bson.M{"lastDate": stamp, "fetchedAt": time.Now().UTC(), "added": added, "lastError": ""}},
		options.UpdateOne().SetUpsert(true),
	)
	if err != nil {
		return err
	}
	if logger != nil {
		logger.Info("tmdb collection import finished", slog.String("date", stamp), slog.Int("added", added))
	}
	return nil
}

func downloadCollectionExport(ctx context.Context, stamp string) (io.ReadCloser, error) {
	name := "collection_ids_" + stamp + ".json.gz"
	urls := []string{
		"https://files.tmdb.org/p/exports/" + name,
		"http://files.tmdb.org/p/exports/" + name,
	}
	var last error
	for _, rawURL := range urls {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			last = err
			continue
		}
		req.Header.Set("User-Agent", "Soulstash/1.0")
		resp, err := exportHTTP.Do(req)
		if err != nil {
			last = err
			continue
		}
		if resp.StatusCode != http.StatusOK {
			resp.Body.Close()
			last = fmt.Errorf("tmdb export %s returned %d", stamp, resp.StatusCode)
			continue
		}
		gz, err := gzip.NewReader(resp.Body)
		if err != nil {
			resp.Body.Close()
			last = err
			continue
		}
		return &gzipBody{gzip: gz, raw: resp.Body}, nil
	}
	if last == nil {
		last = fmt.Errorf("tmdb export %s was not downloaded", stamp)
	}
	return nil, last
}

type gzipBody struct {
	gzip *gzip.Reader
	raw  io.Closer
}

func (g *gzipBody) Read(p []byte) (int, error) { return g.gzip.Read(p) }
func (g *gzipBody) Close() error {
	err := g.gzip.Close()
	if closeErr := g.raw.Close(); err == nil {
		err = closeErr
	}
	return err
}

func insertNewCollections(ctx context.Context, db *mongo.Database, src io.Reader) (int, error) {
	col := db.Collection(mongodb.CollectionTMDBExport)
	var indexErr error
	exportIndex.Do(func() {
		_, indexErr = col.Indexes().CreateOne(ctx, mongo.IndexModel{
			Keys:    bson.D{{Key: "tmdbId", Value: 1}},
			Options: options.Index().SetUnique(true).SetName("tmdb_export_id_unique"),
		})
	})
	if indexErr != nil && !strings.Contains(indexErr.Error(), "already exists") {
		exportIndex = sync.Once{}
		return 0, indexErr
	}

	scanner := bufio.NewScanner(src)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	now := time.Now().UTC()
	batch := make([]mongo.WriteModel, 0, 500)
	added := 0
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		result, err := col.BulkWrite(ctx, batch, options.BulkWrite().SetOrdered(false))
		batch = batch[:0]
		if result != nil {
			added += int(result.UpsertedCount)
		}
		if err == nil {
			return nil
		}
		if bulk, ok := err.(mongo.BulkWriteException); ok {
			for _, writeErr := range bulk.WriteErrors {
				if !writeErr.HasErrorCode(11000) {
					return err
				}
			}
			return nil
		}
		return err
	}

	for scanner.Scan() {
		row, ok := parseCollectionExportLine(scanner.Text())
		if !ok {
			continue
		}
		batch = append(batch, mongo.NewUpdateOneModel().
			SetFilter(bson.M{"tmdbId": row.ID}).
			SetUpdate(bson.M{"$setOnInsert": bson.M{
				"tmdbId":     row.ID,
				"name":       row.Name,
				"marked":     false,
				"adult":      false,
				"score":      0.0,
				"movieCount": 0,
				"addedAt":    now,
			}}).
			SetUpsert(true))
		if len(batch) >= 500 {
			if err := flush(); err != nil {
				return added, err
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return added, err
	}
	if err := flush(); err != nil {
		return added, err
	}
	return added, nil
}

func featuredPage(r *http.Request) int {
	page := 1
	if p, err := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("page"))); err == nil && p > 0 {
		page = p
	}
	return page
}

func featuredLimit(r *http.Request) int {
	if strings.TrimSpace(r.URL.Query().Get("page")) == "" && strings.TrimSpace(r.URL.Query().Get("limit")) == "" {
		return 60
	}
	limit := 12
	if l, err := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit"))); err == nil && l > 0 {
		limit = l
	}
	return limit
}

func (h *ContentHandler) catalogReady(ctx context.Context) bool {
	if h == nil || h.db == nil {
		return false
	}
	count, err := h.db.Collection(mongodb.CollectionTMDBExport).CountDocuments(ctx, bson.M{"marked": true})
	return err == nil && count > 0
}

func catalogListFilter(adminMode int) bson.M {
	filter := bson.M{
		"marked":     true,
		"missing":    bson.M{"$ne": true},
		"movieCount": bson.M{"$gt": 3},
	}
	switch adminMode {
	case 1:
	case 2:
		filter["adult"] = true
	default:
		filter["adult"] = false
	}
	return filter
}

func (h *ContentHandler) featuredFromCatalog(ctx context.Context, adminMode, page, limit int) ([]map[string]any, bool) {
	if !h.catalogReady(ctx) {
		return nil, false
	}
	h.ensureCatalogIndexes(ctx)
	if page < 1 {
		page = 1
	}
	if limit < 1 {
		limit = 12
	}
	if limit > 60 {
		limit = 60
	}
	return h.readCatalogPage(ctx, adminMode, page, limit), true
}

// readCatalogPage returns one score-ordered page. The order is stable: page 1 is
// the highest scores, page 2 is the next scores. Public pages also skip collections
// whose name, overview, or film titles match the adult word list.
func (h *ContentHandler) readCatalogPage(ctx context.Context, adminMode, page, limit int) []map[string]any {
	col := h.db.Collection(mongodb.CollectionTMDBExport)
	sort := bson.D{{Key: "score", Value: -1}, {Key: "name", Value: 1}}
	filter := catalogListFilter(adminMode)
	if adminMode != 0 {
		return catalogEntries(h.readCatalogDocs(ctx, col, filter, sort, (page-1)*limit, limit))
	}
	need := page * limit
	found := make([]map[string]any, 0, need)
	skip := 0
	const chunk = 40
	for len(found) < need && skip < 8000 {
		docs := h.readCatalogDocs(ctx, col, filter, sort, skip, chunk)
		if len(docs) == 0 {
			break
		}
		for _, doc := range docs {
			if collectionKeywordAdult(h.adultEngine, doc) {
				continue
			}
			if entry := storedCollectionEntry(doc); entry != nil {
				found = append(found, entry)
			}
		}
		skip += len(docs)
		if len(docs) < chunk {
			break
		}
	}
	start := (page - 1) * limit
	if start >= len(found) {
		return []map[string]any{}
	}
	end := start + limit
	if end > len(found) {
		end = len(found)
	}
	return found[start:end]
}

func (h *ContentHandler) readCatalogDocs(ctx context.Context, col *mongo.Collection, filter bson.M, sort bson.D, skip, limit int) []bson.M {
	cur, err := col.Find(ctx, filter, options.Find().SetSort(sort).SetSkip(int64(skip)).SetLimit(int64(limit)))
	if err != nil {
		return nil
	}
	defer cur.Close(ctx)
	var docs []bson.M
	if err := cur.All(ctx, &docs); err != nil {
		return nil
	}
	return docs
}

func catalogEntries(docs []bson.M) []map[string]any {
	entries := make([]map[string]any, 0, len(docs))
	for _, doc := range docs {
		if entry := storedCollectionEntry(doc); entry != nil {
			entries = append(entries, entry)
		}
	}
	return entries
}

func collectionKeywordAdult(engine *service.AdultDecisionEngine, doc bson.M) bool {
	if engine == nil {
		return false
	}
	name, _ := doc["name"].(string)
	overview, _ := doc["overview"].(string)
	if engine.HasAdultKeywords(map[string]any{"name": name, "overview": overview}) {
		return true
	}
	for _, raw := range asList(doc["movies"]) {
		movie := asDocument(raw)
		if movie == nil {
			continue
		}
		if movie["adult"] == true {
			return true
		}
		if engine.HasAdultKeywords(map[string]any{"title": stringField(movie["title"])}) {
			return true
		}
	}
	return false
}

var catalogIndexes sync.Once

func (h *ContentHandler) ensureCatalogIndexes(ctx context.Context) {
	if h == nil || h.db == nil {
		return
	}
	catalogIndexes.Do(func() {
		col := h.db.Collection(mongodb.CollectionTMDBExport)
		models := []mongo.IndexModel{
			{Keys: bson.D{{Key: "tmdbId", Value: 1}}, Options: options.Index().SetUnique(true).SetName("tmdb_export_id_unique")},
			{Keys: bson.D{{Key: "score", Value: -1}}, Options: options.Index().SetName("tmdb_export_score")},
			{Keys: bson.D{{Key: "name", Value: 1}}, Options: options.Index().SetName("tmdb_export_name")},
		}
		failed := false
		for _, model := range models {
			_, err := col.Indexes().CreateOne(ctx, model)
			if err != nil && !strings.Contains(strings.ToLower(err.Error()), "already exists") && !strings.Contains(err.Error(), "IndexOptionsConflict") {
				failed = true
			}
		}
		if failed {
			catalogIndexes = sync.Once{}
		}
	})
}

// GetStoredTMDBCollections serves the saved TMDB catalog. Public visitors only
// receive collections with adult off. Every page is the next highest scores,
// in the same order on every request.
func (h *ContentHandler) GetStoredTMDBCollections(w http.ResponseWriter, r *http.Request) {
	entries, ok := h.featuredFromCatalog(r.Context(), h.searchAdminMode(r), featuredPage(r), featuredLimit(r))
	if !ok || entries == nil {
		entries = []map[string]any{}
	}
	writeJSON(w, http.StatusOK, entries)
}

func (h *ContentHandler) searchStoredCollections(ctx context.Context, query string, adminMode int) []map[string]any {
	filter := catalogListFilter(adminMode)
	filter["name"] = bson.M{"$regex": regexp.QuoteMeta(query), "$options": "i"}
	cur, err := h.db.Collection(mongodb.CollectionTMDBExport).Find(ctx, filter,
		options.Find().SetSort(bson.D{{Key: "score", Value: -1}}).SetLimit(12),
	)
	if err != nil {
		return nil
	}
	defer cur.Close(ctx)
	var docs []bson.M
	if err := cur.All(ctx, &docs); err != nil {
		return nil
	}
	out := make([]map[string]any, 0, len(docs))
	for _, doc := range docs {
		if adminMode == 0 && collectionKeywordAdult(h.adultEngine, doc) {
			continue
		}
		id := int(getFloat(doc["tmdbId"]))
		name, _ := doc["name"].(string)
		overview, _ := doc["overview"].(string)
		poster, _ := doc["posterPath"].(string)
		backdrop, _ := doc["backdropPath"].(string)
		out = append(out, map[string]any{
			"id":            id,
			"tmdbId":        id,
			"name":          name,
			"title":         name,
			"overview":      overview,
			"description":   overview,
			"poster_path":   poster,
			"backdrop_path": backdrop,
			"item_count":    int(getFloat(doc["movieCount"])),
			"source":        "tmdb",
			"publisher":     "TMDB",
			"media_type":    "Collection",
		})
	}
	return out
}

func storedCollectionEntry(doc bson.M) map[string]any {
	id := int(getFloat(doc["tmdbId"]))
	if id <= 0 {
		return nil
	}
	name, _ := doc["name"].(string)
	overview, _ := doc["overview"].(string)
	poster, _ := doc["posterPath"].(string)
	backdrop, _ := doc["backdropPath"].(string)
	movies := storedMovies(doc["movies"])
	banner := tmdbBannerURL(backdrop)
	if banner == "" {
		if posterURL := tmdbBannerURL(poster); posterURL != "" {
			banner = posterURL
		}
	}
	if banner == "" {
		for _, item := range movies {
			movie, _ := item.(map[string]any)
			if movie == nil {
				continue
			}
			if url := tmdbBannerURL(stringField(movie["backdrop_path"])); url != "" {
				banner = url
				break
			}
			if url := tmdbBannerURL(stringField(movie["poster_path"])); url != "" {
				banner = url
				break
			}
		}
	}
	count := len(movies)
	if stored := int(getFloat(doc["movieCount"])); stored > count {
		count = stored
	}
	return map[string]any{
		"username": "tmdb",
		"source":   "tmdb",
		"tmdbId":   id,
		"collection": map[string]any{
			"name":          name,
			"description":   overview,
			"banner":        banner,
			"poster_path":   poster,
			"backdrop_path": backdrop,
			"movieCount":    count,
			"movies":        movies,
		},
	}
}

func tmdbBannerURL(path string) string {
	path = strings.TrimSpace(path)
	if path == "" {
		return ""
	}
	if strings.HasPrefix(path, "http://") || strings.HasPrefix(path, "https://") {
		return path
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return "https://image.tmdb.org/t/p/w1280" + path
}

func stringField(value any) string {
	text, _ := value.(string)
	return text
}

func asDocument(value any) map[string]any {
	switch doc := value.(type) {
	case bson.M:
		return map[string]any(doc)
	case map[string]any:
		return doc
	case bson.D:
		out := make(map[string]any, len(doc))
		for _, elem := range doc {
			out[elem.Key] = elem.Value
		}
		return out
	default:
		return nil
	}
}

func asList(value any) []any {
	switch list := value.(type) {
	case bson.A:
		return []any(list)
	case []any:
		return list
	case []bson.M:
		out := make([]any, len(list))
		for i, item := range list {
			out[i] = item
		}
		return out
	case []bson.D:
		out := make([]any, len(list))
		for i, item := range list {
			out[i] = item
		}
		return out
	default:
		return nil
	}
}

func storedMovies(value any) []any {
	raw := asList(value)
	movies := make([]any, 0, len(raw))
	for _, entry := range raw {
		part := asDocument(entry)
		if part == nil || getFloat(part["id"]) <= 0 {
			continue
		}
		movies = append(movies, map[string]any{
			"id":            int(getFloat(part["id"])),
			"title":         stringField(part["title"]),
			"media_type":    "movie",
			"poster_path":   part["poster_path"],
			"backdrop_path": part["backdrop_path"],
			"release_date":  part["release_date"],
			"vote_average":  part["vote_average"],
		})
	}
	return movies
}

func (h *AdminHandler) GetTMDBCollectionStatus(w http.ResponseWriter, r *http.Request) {
	if h.db == nil {
		writeError(w, http.StatusServiceUnavailable, "Database is not connected")
		return
	}
	KickTMDBCollectionImport()
	ctx := r.Context()
	col := h.db.Collection(mongodb.CollectionTMDBExport)
	total, _ := col.CountDocuments(ctx, bson.M{})
	marked, _ := col.CountDocuments(ctx, bson.M{"marked": true})
	adult, _ := col.CountDocuments(ctx, bson.M{"marked": true, "adult": true})
	visible, _ := col.CountDocuments(ctx, catalogListFilter(0))
	var state struct {
		LastDate  string    `bson:"lastDate"`
		FetchedAt time.Time `bson:"fetchedAt"`
		Added     int       `bson:"added"`
		LastError string    `bson:"lastError"`
	}
	_ = h.db.Collection(mongodb.CollectionTMDBExportLog).FindOne(ctx, bson.M{"_id": tmdbExportStateID}).Decode(&state)
	exportMu.Lock()
	importing := exportRunning
	exportMu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"exportDate": state.LastDate,
		"fetchedAt":  state.FetchedAt,
		"added":      state.Added,
		"lastError":  state.LastError,
		"importing":  importing,
		"total":      total,
		"marked":     marked,
		"unmarked":   total - marked,
		"adult":      adult,
		"visible":    visible,
	})
}

func (h *AdminHandler) MarkTMDBCollections(w http.ResponseWriter, r *http.Request) {
	if h.db == nil || h.tmdbClient == nil {
		writeError(w, http.StatusServiceUnavailable, "Database is not connected")
		return
	}
	ctx := r.Context()
	col := h.db.Collection(mongodb.CollectionTMDBExport)
	cur, err := col.Find(ctx, bson.M{"marked": bson.M{"$ne": true}},
		options.Find().SetSort(bson.D{{Key: "tmdbId", Value: 1}}).SetLimit(tmdbMarkBatch),
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to read collections")
		return
	}
	defer cur.Close(ctx)
	var docs []bson.M
	if err := cur.All(ctx, &docs); err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to read collections")
		return
	}

	processed := 0
	lastName := ""
	lastAdult := false
	lastScore := 0.0
	for _, doc := range docs {
		id := int(getFloat(doc["tmdbId"]))
		name, _ := doc["name"].(string)
		if id <= 0 {
			continue
		}
		update := h.markOneCollection(ctx, id, name)
		if marked, _ := update["marked"].(bool); !marked {
			break
		}
		if _, err := col.UpdateOne(ctx, bson.M{"tmdbId": id}, bson.M{"$set": update}); err != nil {
			continue
		}
		processed++
		lastName = name
		lastAdult, _ = update["adult"].(bool)
		lastScore = getFloat(update["score"])
	}
	remaining, _ := col.CountDocuments(ctx, bson.M{"marked": bson.M{"$ne": true}})
	writeJSON(w, http.StatusOK, map[string]any{
		"processed": processed,
		"remaining": remaining,
		"last":      lastName,
		"adult":     lastAdult,
		"score":     lastScore,
	})
}

func (h *AdminHandler) markOneCollection(ctx context.Context, id int, name string) bson.M {
	now := time.Now().UTC()
	detail, err := h.tmdbClient.Get(ctx, fmt.Sprintf("/3/collection/%d", id), map[string]string{"language": "en-US"})
	if err != nil {
		missing := strings.Contains(err.Error(), "404")
		return bson.M{
			"marked":     missing,
			"missing":    missing,
			"adult":      false,
			"score":      0.0,
			"movieCount": 0,
			"markedAt":   now,
		}
	}
	parts, _ := detail["parts"].([]any)
	movies := make([]bson.M, 0, len(parts))
	adult := false
	var sum float64
	var votes int
	for _, raw := range parts {
		part, ok := raw.(map[string]any)
		if !ok || getFloat(part["id"]) <= 0 {
			continue
		}
		if collectionPartAdult(part, h.adultEngine) {
			adult = true
		}
		score := getFloat(part["vote_average"])
		sum += score
		votes++
		title, _ := part["title"].(string)
		movies = append(movies, bson.M{
			"id":            int(getFloat(part["id"])),
			"title":         title,
			"poster_path":   part["poster_path"],
			"backdrop_path": part["backdrop_path"],
			"release_date":  part["release_date"],
			"vote_average":  score,
			"adult":         part["adult"] == true,
		})
	}
	average := 0.0
	if votes > 0 {
		average = sum / float64(votes)
	}
	overview, _ := detail["overview"].(string)
	poster, _ := detail["poster_path"].(string)
	backdrop, _ := detail["backdrop_path"].(string)
	if poster == "" {
		for _, movie := range movies {
			if path, _ := movie["poster_path"].(string); path != "" {
				poster = path
				break
			}
		}
	}
	if name == "" {
		name, _ = detail["name"].(string)
	}
	if !adult && h.adultEngine != nil && h.adultEngine.HasAdultKeywords(map[string]any{"name": name, "overview": overview}) {
		adult = true
	}
	if !adult && h.adultEngine != nil {
		for _, movie := range movies {
			title, _ := movie["title"].(string)
			if h.adultEngine.HasAdultKeywords(map[string]any{"title": title}) {
				adult = true
				break
			}
		}
	}
	return bson.M{
		"name":         name,
		"overview":     overview,
		"posterPath":   poster,
		"backdropPath": backdrop,
		"movies":       movies,
		"movieCount":   len(movies),
		"adult":        adult,
		"score":        average,
		"marked":       true,
		"missing":      false,
		"markedAt":     now,
	}
}

func collectionPartAdult(part map[string]any, engine *service.AdultDecisionEngine) bool {
	if part["adult"] == true {
		return true
	}
	if engine != nil && engine.Evaluate(part) {
		return true
	}
	return false
}
