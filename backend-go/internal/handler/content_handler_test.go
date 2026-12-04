package handler_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"soulstash/internal/domain"
	"soulstash/internal/handler"
	"soulstash/internal/service"

	"github.com/go-chi/chi/v5"
)

type mockTMDBClient struct {
	getFunc    func(ctx context.Context, endpoint string, queryParams map[string]string) (map[string]any, error)
	getRawFunc func(ctx context.Context, endpoint string, queryParams map[string]string) ([]byte, error)
}

func (m *mockTMDBClient) Get(ctx context.Context, endpoint string, queryParams map[string]string) (map[string]any, error) {
	if m.getFunc != nil {
		return m.getFunc(ctx, endpoint, queryParams)
	}
	return map[string]any{}, nil
}

func (m *mockTMDBClient) GetRaw(ctx context.Context, endpoint string, queryParams map[string]string) ([]byte, error) {
	if m.getRawFunc != nil {
		return m.getRawFunc(ctx, endpoint, queryParams)
	}
	return []byte(`{"results":[]}`), nil
}

type mockRatingsService struct {
	resolveFunc func(ctx context.Context, tmdbID int, mediaType string, seedImdbID string, seedVoteAvg *float64) (*domain.RatingRecord, error)
	listFunc    func(ctx context.Context, mediaType string, limit int) ([]domain.RatingRecord, error)
}

func (m *mockRatingsService) ResolveRating(ctx context.Context, tmdbID int, mediaType string, seedImdbID string, seedVoteAvg *float64) (*domain.RatingRecord, error) {
	if m.resolveFunc != nil {
		return m.resolveFunc(ctx, tmdbID, mediaType, seedImdbID, seedVoteAvg)
	}
	val := 8.5
	return &domain.RatingRecord{
		TmdbID:     tmdbID,
		MediaType:  mediaType,
		ImdbRating: &val,
	}, nil
}

func (m *mockRatingsService) BatchEnrich(ctx context.Context, items []map[string]any) []map[string]any {
	return items
}

func (m *mockRatingsService) ListRatings(ctx context.Context, mediaType string, limit int) ([]domain.RatingRecord, error) {
	if m.listFunc != nil {
		return m.listFunc(ctx, mediaType, limit)
	}
	return []domain.RatingRecord{}, nil
}

func (m *mockRatingsService) GetStoredRating(ctx context.Context, tmdbID int, mediaType string) (*domain.RatingRecord, error) {
	return &domain.RatingRecord{TmdbID: tmdbID, MediaType: mediaType}, nil
}

func (m *mockRatingsService) GetCounters(ctx context.Context) (*domain.AppMetrics, error) {
	return &domain.AppMetrics{}, nil
}

func TestContentHandler_QueryRatingsReturnsSortedTableEnvelope(t *testing.T) {
	var gotMediaType string
	var gotLimit int
	ratingsSvc := &mockRatingsService{
		listFunc: func(ctx context.Context, mediaType string, limit int) ([]domain.RatingRecord, error) {
			gotMediaType, gotLimit = mediaType, limit
			return []domain.RatingRecord{{TmdbID: 7, MediaType: "Series"}}, nil
		},
	}
	h := handler.NewContentHandler(&mockTMDBClient{}, ratingsSvc, service.NewAdultDecisionEngine(), nil, "testsecret")
	r := chi.NewRouter()
	r.Get("/ratings", h.QueryRatings)
	req := httptest.NewRequest(http.MethodGet, "/ratings?mediaType=tv&limit=20000", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d: %s", w.Code, w.Body.String())
	}
	if gotMediaType != "tv" || gotLimit != 10000 {
		t.Fatalf("expected normalized service query and capped limit, got type=%q limit=%d", gotMediaType, gotLimit)
	}
	var payload map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}
	items, ok := payload["items"].([]any)
	if !ok || len(items) != 1 {
		t.Fatalf("expected ratings table envelope, got %#v", payload)
	}
}

func TestContentHandler_GetContentFilterReturnsTreeAndKeywords(t *testing.T) {
	h := handler.NewContentHandler(&mockTMDBClient{}, &mockRatingsService{}, service.NewAdultDecisionEngine(), nil, "testsecret")
	r := chi.NewRouter()
	r.Get("/content-filter", h.GetContentFilter)
	req := httptest.NewRequest(http.MethodGet, "/content-filter", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d: %s", w.Code, w.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}
	if _, ok := payload["tree"].(map[string]any); !ok {
		t.Fatalf("expected a decision tree object, got %#v", payload["tree"])
	}
	if keywords, ok := payload["keywords"].([]any); !ok || len(keywords) == 0 {
		t.Fatalf("expected default keywords, got %#v", payload["keywords"])
	}
}

func TestContentHandler_SearchRejectsContentQueries(t *testing.T) {
	h := handler.NewContentHandler(&mockTMDBClient{}, &mockRatingsService{}, service.NewAdultDecisionEngine(), nil, "testsecret")
	r := chi.NewRouter()
	r.Get("/search", h.Search)
	req := httptest.NewRequest(http.MethodGet, "/search?q=Dune", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code != http.StatusGone {
		t.Fatalf("expected 410 for content search, got %d", w.Code)
	}
}

func TestContentHandler_GetPlayerSourcesUsesTMDBVideoEndpoint(t *testing.T) {
	var gotEndpoint string
	mockTMDB := &mockTMDBClient{
		getRawFunc: func(ctx context.Context, endpoint string, params map[string]string) ([]byte, error) {
			gotEndpoint = endpoint
			return []byte(`{"results":[{"key":"official-trailer","site":"YouTube","type":"Trailer"}]}`), nil
		},
	}
	h := handler.NewContentHandler(mockTMDB, &mockRatingsService{}, service.NewAdultDecisionEngine(), nil, "testsecret")
	r := chi.NewRouter()
	r.Get("/player/sources", h.GetPlayerSources)
	req := httptest.NewRequest(http.MethodGet, "/player/sources?mediaType=movie&tmdbId=42", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if gotEndpoint != "/3/movie/42/videos" {
		t.Fatalf("expected TMDB video endpoint with /3 prefix, got %q", gotEndpoint)
	}
	var payload map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}
	sources, ok := payload["sources"].([]any)
	if !ok || len(sources) != 1 {
		t.Fatalf("expected a YouTube source, got %#v", payload["sources"])
	}
	url := sources[0].(map[string]any)["url"].(string)
	if !strings.Contains(url, "official-trailer") {
		t.Fatalf("expected the YouTube embed URL, got %q", url)
	}
}
