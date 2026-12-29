package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"soulstash/internal/middleware"

	"github.com/go-chi/chi/v5"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const developerLogsCollection = "developer_logs"

type developerLogPayload struct {
	Provider      string           `json:"provider" bson:"provider"`
	SourceID      string           `json:"sourceId" bson:"sourceId"`
	StreamURL     string           `json:"streamUrl" bson:"streamUrl"`
	MediaTitle    string           `json:"mediaTitle" bson:"mediaTitle"`
	MediaType     string           `json:"mediaType" bson:"mediaType"`
	TMDBID        string           `json:"tmdbId" bson:"tmdbId"`
	Season        int              `json:"season,omitempty" bson:"season,omitempty"`
	Episode       int              `json:"episode,omitempty" bson:"episode,omitempty"`
	Reason         string           `json:"reason,omitempty" bson:"reason,omitempty"`
	FailStage      string           `json:"failStage,omitempty" bson:"failStage,omitempty"`
	TimeoutMs      int              `json:"timeoutMs,omitempty" bson:"timeoutMs,omitempty"`
	Attempts       int              `json:"attempts,omitempty" bson:"attempts,omitempty"`
	FirstMediaMs   int64            `json:"firstMediaMs,omitempty" bson:"firstMediaMs,omitempty"`
	NetworkType    string           `json:"networkType,omitempty" bson:"networkType,omitempty"`
	WebViewVersion string           `json:"webviewVersion,omitempty" bson:"webviewVersion,omitempty"`
	AppVersion     string           `json:"appVersion,omitempty" bson:"appVersion,omitempty"`
	Platform       string           `json:"platform,omitempty" bson:"platform,omitempty"`
	Viewport       map[string]any   `json:"viewport,omitempty" bson:"viewport,omitempty"`
	Timeline       []map[string]any `json:"timeline,omitempty" bson:"timeline,omitempty"`
	NetworkEvents  []map[string]any `json:"networkEvents,omitempty" bson:"networkEvents,omitempty"`
	ConsoleEvents  []map[string]any `json:"consoleEvents,omitempty" bson:"consoleEvents,omitempty"`
	PostMessages   []map[string]any `json:"postMessages,omitempty" bson:"postMessages,omitempty"`
	UIEvents       []map[string]any `json:"uiEvents,omitempty" bson:"uiEvents,omitempty"`
}

func summarizeDeveloperLog(doc developerLogPayload) map[string]any {
	manifests := make([]string, 0)
	subtitles := make([]string, 0)
	media := make([]string, 0)
	seen := make(map[string]bool)
	addUnique := func(dst *[]string, val string) {
		if val == "" || seen[val] || len(*dst) >= 50 {
			return
		}
		seen[val] = true
		*dst = append(*dst, val)
	}
	for _, ev := range doc.NetworkEvents {
		tag, _ := ev["tag"].(string)
		url, _ := ev["url"].(string)
		switch tag {
		case "manifest":
			addUnique(&manifests, url)
		case "subtitle":
			addUnique(&subtitles, url)
		case "media":
			addUnique(&media, url)
		}
	}
	return map[string]any{
		"networkCount":     len(doc.NetworkEvents),
		"consoleCount":     len(doc.ConsoleEvents),
		"postMessageCount": len(doc.PostMessages),
		"uiEventCount":     len(doc.UIEvents),
		"manifests":        manifests,
		"subtitles":        subtitles,
		"mediaUrls":        media,
	}
}

func (h *AdminHandler) PostDeveloperLog(w http.ResponseWriter, r *http.Request) {
	if h.db == nil {
		writeError(w, http.StatusServiceUnavailable, "Database unavailable")
		return
	}
	claims := middleware.GetUserFromContext(r.Context())
	maxBytes := int64(512 << 10)
	if claims != nil {
		maxBytes = 5 << 20
	}
	var body developerLogPayload
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBytes)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid developer log payload: "+err.Error())
		return
	}

	body.Provider = strings.TrimSpace(body.Provider)
	if body.Provider == "" {
		body.Provider = "unknown"
	}

	// Cap stored diagnostic array sizes to protect MongoDB storage.
	if len(body.NetworkEvents) > 60 {
		body.NetworkEvents = body.NetworkEvents[:60]
	}
	if len(body.ConsoleEvents) > 60 {
		body.ConsoleEvents = body.ConsoleEvents[:60]
	}
	if len(body.Timeline) > 40 {
		body.Timeline = body.Timeline[:40]
	}

	adminUsername := ""
	if claims != nil {
		adminUsername = claims.Username
	}

	record := bson.M{
		"createdAt":      time.Now().UTC(),
		"adminUsername":  adminUsername,
		"provider":       body.Provider,
		"sourceId":       body.SourceID,
		"streamUrl":      body.StreamURL,
		"mediaTitle":     body.MediaTitle,
		"mediaType":      body.MediaType,
		"tmdbId":         body.TMDBID,
		"season":         body.Season,
		"episode":        body.Episode,
		"reason":         body.Reason,
		"failStage":      body.FailStage,
		"timeoutMs":      body.TimeoutMs,
		"attempts":       body.Attempts,
		"firstMediaMs":   body.FirstMediaMs,
		"networkType":    body.NetworkType,
		"webviewVersion": body.WebViewVersion,
		"appVersion":     body.AppVersion,
		"platform":       body.Platform,
		"viewport":       body.Viewport,
		"timeline":       body.Timeline,
		"networkEvents":  body.NetworkEvents,
		"consoleEvents":  body.ConsoleEvents,
		"postMessages":   body.PostMessages,
		"uiEvents":       body.UIEvents,
		"summary":        summarizeDeveloperLog(body),
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	res, err := h.db.Collection(developerLogsCollection).InsertOne(ctx, record)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to save developer log")
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"success": true,
		"id":      res.InsertedID,
		"summary": record["summary"],
	})
}

func (h *AdminHandler) GetDeveloperLogs(w http.ResponseWriter, r *http.Request) {
	if h.db == nil {
		writeError(w, http.StatusServiceUnavailable, "Database unavailable")
		return
	}
	limit := int64(50)
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n > 0 && n <= 200 {
			limit = n
		}
	}
	filter := bson.M{}
	if provider := strings.TrimSpace(r.URL.Query().Get("provider")); provider != "" {
		filter["provider"] = provider
	}

	opts := options.Find().
		SetSort(bson.D{{Key: "createdAt", Value: -1}}).
		SetLimit(limit).
		SetProjection(bson.M{
			"networkEvents": 0,
			"consoleEvents": 0,
			"postMessages":  0,
			"uiEvents":      0,
		})

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	cur, err := h.db.Collection(developerLogsCollection).Find(ctx, filter, opts)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to fetch developer logs")
		return
	}
	defer cur.Close(ctx)

	logs := make([]bson.M, 0)
	if err := cur.All(ctx, &logs); err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to decode developer logs")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"logs": logs})
}

func (h *AdminHandler) GetDeveloperLogByID(w http.ResponseWriter, r *http.Request) {
	if h.db == nil {
		writeError(w, http.StatusServiceUnavailable, "Database unavailable")
		return
	}
	oid, err := bson.ObjectIDFromHex(chi.URLParam(r, "id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "Invalid log id")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	var doc bson.M
	if err := h.db.Collection(developerLogsCollection).FindOne(ctx, bson.M{"_id": oid}).Decode(&doc); err != nil {
		writeError(w, http.StatusNotFound, "Developer log not found")
		return
	}
	writeJSON(w, http.StatusOK, doc)
}

func (h *AdminHandler) DeleteDeveloperLog(w http.ResponseWriter, r *http.Request) {
	if h.db == nil {
		writeError(w, http.StatusServiceUnavailable, "Database unavailable")
		return
	}
	oid, err := bson.ObjectIDFromHex(chi.URLParam(r, "id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "Invalid log id")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	if _, err := h.db.Collection(developerLogsCollection).DeleteOne(ctx, bson.M{"_id": oid}); err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to delete developer log")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true})
}

const playerTelemetryCollection = "player_telemetry"

type playerTelemetryPayload struct {
	AppVersion string           `json:"appVersion,omitempty" bson:"appVersion,omitempty"`
	Platform   string           `json:"platform,omitempty" bson:"platform,omitempty"`
	Events     []map[string]any `json:"events" bson:"events"`
}

// PostPlayerTelemetry accepts small, silent, throttled player error/deadlock/fallback batches
// from Alpha/Beta/Prod clients (no auth required, capped to 64 KB & 30 events per batch).
func (h *AdminHandler) PostPlayerTelemetry(w http.ResponseWriter, r *http.Request) {
	if h.db == nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false})
		return
	}
	var body playerTelemetryPayload
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "Invalid telemetry payload")
		return
	}
	if len(body.Events) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "saved": 0})
		return
	}
	if len(body.Events) > 30 {
		body.Events = body.Events[:30]
	}
	now := time.Now().UTC()
	docs := make([]any, 0, len(body.Events))
	for _, ev := range body.Events {
		if ev == nil {
			continue
		}
		docs = append(docs, bson.M{
			"createdAt":  now,
			"appVersion": strings.TrimSpace(body.AppVersion),
			"platform":   strings.TrimSpace(body.Platform),
			"event":      ev,
		})
	}
	if len(docs) > 0 {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		_, _ = h.db.Collection(playerTelemetryCollection).InsertMany(ctx, docs)
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "saved": len(docs)})
}
