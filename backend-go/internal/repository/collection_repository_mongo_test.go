package repository

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"soulstash/internal/platform/mongodb"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// These tests need a real MongoDB because the add/remove update is an aggregation
// pipeline. They use a throwaway database and skip when no server is reachable.
func testMongoDatabase(t *testing.T) *mongo.Database {
	t.Helper()
	uri := os.Getenv("MONGO_TEST_URI")
	if uri == "" {
		uri = "mongodb://localhost:27017"
	}
	client, err := mongo.Connect(options.Client().ApplyURI(uri).SetServerSelectionTimeout(2 * time.Second))
	if err != nil {
		t.Skipf("MongoDB not available: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := client.Ping(ctx, nil); err != nil {
		_ = client.Disconnect(context.Background())
		t.Skipf("MongoDB not available: %v", err)
	}
	db := client.Database(fmt.Sprintf("soulstash_repo_test_%d", time.Now().UnixNano()))
	t.Cleanup(func() {
		_ = db.Drop(context.Background())
		_ = client.Disconnect(context.Background())
	})
	return db
}

func collectionMovieIDs(t *testing.T, db *mongo.Database, userID bson.ObjectID, name string) []string {
	t.Helper()
	var doc struct {
		Collections []struct {
			Name       string   `bson:"name"`
			MovieCount int      `bson:"movieCount"`
			Movies     []bson.M `bson:"movies"`
		} `bson:"collections"`
	}
	if err := db.Collection(mongodb.CollectionUsers).FindOne(context.Background(), bson.M{"_id": userID}).Decode(&doc); err != nil {
		t.Fatalf("read user: %v", err)
	}
	for _, c := range doc.Collections {
		if c.Name != name {
			continue
		}
		if c.MovieCount != len(c.Movies) {
			t.Fatalf("%s movieCount = %d, want %d", name, c.MovieCount, len(c.Movies))
		}
		ids := make([]string, 0, len(c.Movies))
		for _, m := range c.Movies {
			ids = append(ids, fmt.Sprint(m["id"]))
		}
		return ids
	}
	t.Fatalf("collection %q not found", name)
	return nil
}

func TestMongoCollectionItemMutations(t *testing.T) {
	db := testMongoDatabase(t)
	ctx := context.Background()
	repo := NewCollectionRepository(db)

	userID := bson.NewObjectID()
	otherUserID := bson.NewObjectID()
	customID := bson.NewObjectID()
	collections := func() bson.A {
		return bson.A{
			bson.M{"_id": bson.NewObjectID(), "name": "Watched", "movies": bson.A{}, "movieCount": 0},
			bson.M{"_id": bson.NewObjectID(), "name": "Watchlist", "movieCount": 1, "movies": bson.A{
				bson.M{"id": int32(550), "movieId": int32(550), "title": "Fight Club"},
			}},
			bson.M{"_id": customID, "name": "Favourites", "movieCount": 2, "movies": bson.A{
				bson.M{"id": float64(13), "movieId": float64(13), "title": "Forrest Gump"},
				bson.M{"id": "kartoons-naruto", "seriesId": "kartoons-naruto", "title": "Naruto"},
			}},
		}
	}
	_, err := db.Collection(mongodb.CollectionUsers).InsertMany(ctx, []any{
		bson.M{"_id": userID, "username": "collector", "collectionVersion": 7, "collections": collections()},
		bson.M{"_id": otherUserID, "username": "bystander", "collectionVersion": 1, "collections": collections()},
	})
	if err != nil {
		t.Fatalf("seed users: %v", err)
	}

	// Add to Watched by name; the same title must leave Watchlist in the same write.
	version, found, err := repo.PushCollectionItem(ctx, userID.Hex(), "Watched", map[string]any{
		"id": 550, "movieId": 550, "title": "$9.99", "media_type": "Movie",
	}, "Watchlist")
	if err != nil || !found {
		t.Fatalf("push to Watched: found=%v err=%v", found, err)
	}
	if version != 8 {
		t.Fatalf("version after push = %d, want 8", version)
	}
	if got := collectionMovieIDs(t, db, userID, "Watched"); len(got) != 1 || got[0] != "550" {
		t.Fatalf("Watched = %v, want [550]", got)
	}
	if got := collectionMovieIDs(t, db, userID, "Watchlist"); len(got) != 0 {
		t.Fatalf("Watchlist = %v, want empty", got)
	}

	// The client addresses custom collections by the hex form of an ObjectID _id.
	version, found, err = repo.PushCollectionItem(ctx, userID.Hex(), customID.Hex(), map[string]any{
		"id": 680, "movieId": 680, "title": "Pulp Fiction",
	}, "")
	if err != nil || !found {
		t.Fatalf("push by ObjectID hex: found=%v err=%v", found, err)
	}
	if version != 9 {
		t.Fatalf("version after second push = %d, want 9", version)
	}
	if got := collectionMovieIDs(t, db, userID, "Favourites"); len(got) != 3 {
		t.Fatalf("Favourites = %v, want 3 items", got)
	}

	// Remove by ObjectID hex: a number stored as a double, then a text id.
	if _, found, err = repo.PullCollectionItem(ctx, userID.Hex(), customID.Hex(), "13"); err != nil || !found {
		t.Fatalf("pull double id: found=%v err=%v", found, err)
	}
	if _, found, err = repo.PullCollectionItem(ctx, userID.Hex(), customID.Hex(), "kartoons-naruto"); err != nil || !found {
		t.Fatalf("pull text id: found=%v err=%v", found, err)
	}
	if got := collectionMovieIDs(t, db, userID, "Favourites"); len(got) != 1 || got[0] != "680" {
		t.Fatalf("Favourites = %v, want [680]", got)
	}

	// A collection that does not exist reports not found instead of touching anything.
	if _, found, err = repo.PullCollectionItem(ctx, userID.Hex(), "Nope", "680"); err != nil || found {
		t.Fatalf("pull from missing collection: found=%v err=%v", found, err)
	}

	// Another user with the same collection names is untouched.
	if got := collectionMovieIDs(t, db, otherUserID, "Watchlist"); len(got) != 1 {
		t.Fatalf("other user's Watchlist = %v, want 1 item", got)
	}
	if got := collectionMovieIDs(t, db, otherUserID, "Favourites"); len(got) != 2 {
		t.Fatalf("other user's Favourites = %v, want 2 items", got)
	}
}
