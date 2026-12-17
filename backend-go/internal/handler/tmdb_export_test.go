package handler

import (
	"testing"
	"time"

	"soulstash/internal/service"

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

func TestCollectionKeywordAdult(t *testing.T) {
	engine := service.NewAdultDecisionEngine()
	if !collectionKeywordAdult(engine, bson.M{"name": "Erotic Nights", "overview": "A romance"}) {
		t.Fatal("keyword collection should be hidden")
	}
	if collectionKeywordAdult(engine, bson.M{
		"name":     "The Mummy Collection",
		"overview": "An adventure",
		"movies":   bson.A{bson.D{{Key: "id", Value: 1735}, {Key: "title", Value: "The Mummy"}, {Key: "adult", Value: false}}},
	}) {
		t.Fatal("mummy collection should stay visible")
	}
	if !collectionKeywordAdult(engine, bson.M{
		"name":   "Mixed",
		"movies": bson.A{bson.D{{Key: "title", Value: "Safe"}, {Key: "adult", Value: true}}},
	}) {
		t.Fatal("a film flagged adult should hide the collection")
	}
}
