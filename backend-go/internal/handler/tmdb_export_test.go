package handler

import (
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestExportDateStampUsesYesterday(t *testing.T) {
	now := time.Date(2026, 12, 17, 15, 0, 0, 0, time.UTC)
	if got := exportDateStamp(now.AddDate(0, 0, -1)); got != "12_16_2026" {
		t.Fatalf("yesterday stamp = %s", got)
	}
}

func TestParseCollectionExportLine(t *testing.T) {
	row, ok := parseCollectionExportLine(`{"id":1827661,"name":"iNumber Number Collection"}`)
	if !ok || row.ID != 1827661 || row.Name != "iNumber Number Collection" {
		t.Fatalf("parsed %#v ok=%v", row, ok)
	}
	if _, ok := parseCollectionExportLine(""); ok {
		t.Fatal("blank line should be skipped")
	}
	if _, ok := parseCollectionExportLine(`{"id":0,"name":"Nope"}`); ok {
		t.Fatal("zero id should be skipped")
	}
}

func TestStoredMoviesReadsBSONDocuments(t *testing.T) {
	movies := storedMovies(bson.A{
		bson.D{
			{Key: "id", Value: int32(1735)},
			{Key: "title", Value: "The Mummy"},
			{Key: "poster_path", Value: "/mummy.jpg"},
			{Key: "backdrop_path", Value: "/mummy-bg.jpg"},
			{Key: "release_date", Value: "1999-05-07"},
			{Key: "vote_average", Value: 6.9},
		},
	})
	if len(movies) != 1 {
		t.Fatalf("movies = %#v", movies)
	}
	movie := movies[0].(map[string]any)
	if movie["title"] != "The Mummy" || movie["poster_path"] != "/mummy.jpg" {
		t.Fatalf("movie = %#v", movie)
	}
}

func TestStoredCollectionEntryBanner(t *testing.T) {
	entry := storedCollectionEntry(bson.M{
		"tmdbId":       1733,
		"name":         "The Mummy Collection",
		"backdropPath": "/bg.jpg",
		"movieCount":   4,
		"movies": bson.A{
			bson.D{{Key: "id", Value: 1735}, {Key: "title", Value: "The Mummy"}, {Key: "poster_path", Value: "/p.jpg"}},
		},
	})
	if entry == nil {
		t.Fatal("missing entry")
	}
	col := entry["collection"].(map[string]any)
	if col["banner"] != "https://image.tmdb.org/t/p/w1280/bg.jpg" {
		t.Fatalf("banner = %v", col["banner"])
	}
	if len(col["movies"].([]any)) != 1 {
		t.Fatal("movies were dropped")
	}
}

func TestShufflePageOneStaysStableForADay(t *testing.T) {
	sample := func() []map[string]any {
		out := make([]map[string]any, 6)
		for i := range out {
			out[i] = map[string]any{"tmdbId": i + 1}
		}
		return out
	}
	first := sample()
	second := sample()
	shuffleWithSeed(first, "2026-12-18")
	shuffleWithSeed(second, "2026-12-18")
	for i := range first {
		if first[i]["tmdbId"] != second[i]["tmdbId"] {
			t.Fatal("the same day should keep the same order")
		}
	}
	seen := map[any]bool{}
	for _, item := range first {
		seen[item["tmdbId"]] = true
	}
	if len(seen) != 6 {
		t.Fatal("shuffle dropped a collection")
	}
}
