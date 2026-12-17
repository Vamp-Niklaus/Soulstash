package repository

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"soulstash/internal/domain"
	"soulstash/internal/platform/mongodb"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// CollectionRepository defines methods for managing user collections and social connections
type CollectionRepository interface {
	GetUser(ctx context.Context, userIDOrUsername string) (*domain.User, error)
	UpdateCollections(ctx context.Context, userID string, collections []domain.UserCollection) error
	// PullCollectionItem removes one title inside MongoDB and returns the new version.
	// It does not load or return the collection.
	PullCollectionItem(ctx context.Context, userID, collectionID, contentID string) (version int, found bool, err error)
	// PushCollectionItem appends one title inside MongoDB and returns the new version.
	// alsoRemoveFrom, when set, drops that same title from the named collection in the same write.
	PushCollectionItem(ctx context.Context, userID, collectionID string, movie map[string]any, alsoRemoveFrom string) (version int, found bool, err error)
	IncrementVersion(ctx context.Context, userID string) (int, error)
	FollowUser(ctx context.Context, currentUsername, targetUsername string) error
	UnfollowUser(ctx context.Context, currentUsername, targetUsername string) error
	GetFollowers(ctx context.Context, username string) ([]string, error)
	GetFollowing(ctx context.Context, username string) ([]string, error)
	AddFavoritePerson(ctx context.Context, userID string, person any) error
	RemoveFavoritePerson(ctx context.Context, userID string, personID int) error
	SetFavoritePrivacy(ctx context.Context, userID string, isPublic bool) error
	AddFavoriteList(ctx context.Context, userID string, list any) error
	RemoveFavoriteList(ctx context.Context, userID, key string) error
	SetFavoriteListsPrivacy(ctx context.Context, userID string, isPublic bool) error
	GetPublishedCollections(ctx context.Context) ([]map[string]any, error)
}

type mongoCollectionRepo struct {
	db *mongo.Database
}

// NewCollectionRepository creates a new collection repository
func NewCollectionRepository(db *mongo.Database) CollectionRepository {
	return &mongoCollectionRepo{db: db}
}

func (r *mongoCollectionRepo) GetUser(ctx context.Context, userIDOrUsername string) (*domain.User, error) {
	coll := r.db.Collection(mongodb.CollectionUsers)

	trimmed := strings.TrimSpace(userIDOrUsername)
	var filter bson.M
	if objID, ok := parseObjectIDOrUsername(trimmed); ok {
		filter = bson.M{
			"$or": []bson.M{
				{"_id": objID},
				{"username": bson.M{"$regex": fmt.Sprintf("^%s$", regexp.QuoteMeta(trimmed)), "$options": "i"}},
			},
		}
	} else {
		filter = bson.M{
			"username": bson.M{"$regex": fmt.Sprintf("^%s$", regexp.QuoteMeta(trimmed)), "$options": "i"},
		}
	}

	var user domain.User
	err := coll.FindOne(ctx, filter).Decode(&user)
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			return nil, domain.ErrNotFound
		}
		return nil, fmt.Errorf("user find error: %w", err)
	}
	return &user, nil
}

func (r *mongoCollectionRepo) UpdateCollections(ctx context.Context, userID string, collections []domain.UserCollection) error {
	coll := r.db.Collection(mongodb.CollectionUsers)
	filter := bson.M{}
	if objID, ok := parseObjectIDOrUsername(userID); ok {
		filter["_id"] = objID
	} else {
		filter["username"] = userID
	}

	_, err := coll.UpdateOne(ctx, filter, bson.M{
		"$set": bson.M{
			"collections": collections,
			"updatedAt":   time.Now(),
		},
		"$inc": bson.M{
			"collectionVersion": 1,
		},
	})
	return err
}

func (r *mongoCollectionRepo) PullCollectionItem(ctx context.Context, userID, collectionID, contentID string) (int, bool, error) {
	return r.mutateCollectionItem(ctx, userID, collectionID, contentID, nil, "")
}

func (r *mongoCollectionRepo) PushCollectionItem(ctx context.Context, userID, collectionID string, movie map[string]any, alsoRemoveFrom string) (int, bool, error) {
	return r.mutateCollectionItem(ctx, userID, collectionID, movieContentID(movie), movie, alsoRemoveFrom)
}

// mutateCollectionItem updates one collection inside MongoDB. movie == nil removes contentID.
// The user document stays in the database; only the new version number comes back.
func (r *mongoCollectionRepo) mutateCollectionItem(ctx context.Context, userID, collectionID, contentID string, movie map[string]any, alsoRemoveFrom string) (int, bool, error) {
	coll := r.db.Collection(mongodb.CollectionUsers)
	filter := userFilter(userID)
	id := strings.TrimSpace(collectionID)
	collectionMatch := []bson.M{
		{"collections.name": id},
		{"collections._id": id},
		{"collections.name": bson.M{"$regex": "^" + regexp.QuoteMeta(id) + "$", "$options": "i"}},
	}
	// Collections created by the older backend keep an ObjectID _id, and the client sends its hex form.
	if objID, err := bson.ObjectIDFromHex(id); err == nil {
		collectionMatch = append(collectionMatch, bson.M{"collections._id": objID})
	}
	filter["$or"] = collectionMatch

	now := time.Now()
	var moviesExpr any
	var countExpr any
	if movie == nil {
		kept := bson.M{
			"$filter": bson.M{
				"input": bson.M{"$ifNull": bson.A{"$$c.movies", bson.A{}}},
				"as":    "m",
				"cond":  bson.M{"$not": bson.A{movieIDMatchExpr(strings.TrimSpace(contentID))}},
			},
		}
		moviesExpr = kept
		countExpr = bson.M{"$size": kept}
	} else {
		moviesExpr = bson.M{"$concatArrays": bson.A{
			bson.M{"$ifNull": bson.A{"$$c.movies", bson.A{}}},
			// $literal keeps a title such as "$9.99" from being read as a field path.
			bson.A{bson.M{"$literal": movie}},
		}}
		countExpr = bson.M{"$add": bson.A{
			bson.M{"$size": bson.M{"$ifNull": bson.A{"$$c.movies", bson.A{}}}},
			1,
		}}
	}

	isTarget := bson.M{"$or": bson.A{
		bson.M{"$eq": bson.A{"$$c.name", id}},
		bson.M{"$eq": bson.A{bson.M{"$toLower": bson.M{"$ifNull": bson.A{"$$c.name", ""}}}, strings.ToLower(id)}},
		bson.M{"$eq": bson.A{bson.M{"$toString": bson.M{"$ifNull": bson.A{"$$c._id", ""}}}, id}},
	}}
	targetUpdate := bson.M{"$mergeObjects": bson.A{
		"$$c",
		bson.M{"movies": moviesExpr, "movieCount": countExpr, "updatedAt": now},
	}}
	var inExpr any = bson.M{"$cond": bson.A{isTarget, targetUpdate, "$$c"}}
	oppositeName := strings.ToLower(strings.TrimSpace(alsoRemoveFrom))
	if movie != nil && oppositeName != "" && strings.TrimSpace(contentID) != "" && oppositeName != strings.ToLower(id) {
		isOpposite := bson.M{"$eq": bson.A{
			bson.M{"$toLower": bson.M{"$ifNull": bson.A{"$$c.name", ""}}},
			oppositeName,
		}}
		kept := bson.M{
			"$filter": bson.M{
				"input": bson.M{"$ifNull": bson.A{"$$c.movies", bson.A{}}},
				"as":    "m",
				"cond":  bson.M{"$not": bson.A{movieIDMatchExpr(strings.TrimSpace(contentID))}},
			},
		}
		inExpr = bson.M{"$cond": bson.A{
			isTarget,
			targetUpdate,
			bson.M{"$cond": bson.A{
				isOpposite,
				bson.M{"$mergeObjects": bson.A{
					"$$c",
					bson.M{"movies": kept, "movieCount": bson.M{"$size": kept}, "updatedAt": now},
				}},
				"$$c",
			}},
		}}
	}
	pipeline := mongo.Pipeline{
		bson.D{{Key: "$set", Value: bson.M{
			"collections": bson.M{"$map": bson.M{
				"input": bson.M{"$ifNull": bson.A{"$collections", bson.A{}}},
				"as":    "c",
				"in":    inExpr,
			}},
			"collectionVersion": bson.M{"$add": bson.A{bson.M{"$ifNull": bson.A{"$collectionVersion", 0}}, 1}},
			"updatedAt":         now,
		}}},
	}

	opts := options.FindOneAndUpdate().SetReturnDocument(options.After).SetProjection(bson.M{"collectionVersion": 1})
	var updated struct {
		CollectionVersion int `bson:"collectionVersion"`
	}
	err := coll.FindOneAndUpdate(ctx, filter, pipeline, opts).Decode(&updated)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return updated.CollectionVersion, true, nil
}

func movieContentID(movie map[string]any) string {
	if movie == nil {
		return ""
	}
	for _, key := range []string{"movieId", "seriesId", "id", "tmdbId", "tmdbID", "contentId", "mediaId"} {
		raw, ok := movie[key]
		if !ok || raw == nil {
			continue
		}
		switch n := raw.(type) {
		case int:
			if n != 0 {
				return strconv.Itoa(n)
			}
		case int32:
			if n != 0 {
				return strconv.FormatInt(int64(n), 10)
			}
		case int64:
			if n != 0 {
				return strconv.FormatInt(n, 10)
			}
		case float64:
			if n != 0 {
				return strconv.FormatInt(int64(n), 10)
			}
		case string:
			s := strings.TrimSpace(n)
			if s != "" && s != "0" {
				return s
			}
		default:
			s := strings.TrimSpace(fmt.Sprint(raw))
			if s != "" && s != "0" && s != "<nil>" {
				return s
			}
		}
	}
	return ""
}

func movieIDMatchExpr(contentID string) bson.M {
	fields := []string{"id", "movieId", "seriesId", "tmdbId", "tmdbID", "mediaId", "contentId", "movie_id", "series_id", "media_id", "tmdb_id", "content_id"}
	checks := make(bson.A, 0, len(fields))
	for _, field := range fields {
		checks = append(checks, bson.M{"$eq": bson.A{
			bson.M{"$toString": bson.M{"$ifNull": bson.A{"$$m." + field, ""}}},
			contentID,
		}})
	}
	return bson.M{"$or": checks}
}

func (r *mongoCollectionRepo) IncrementVersion(ctx context.Context, userID string) (int, error) {
	coll := r.db.Collection(mongodb.CollectionUsers)
	filter := bson.M{}
	if objID, ok := parseObjectIDOrUsername(userID); ok {
		filter["_id"] = objID
	} else {
		filter["username"] = userID
	}

	var updated struct {
		CollectionVersion int `bson:"collectionVersion"`
	}
	err := coll.FindOneAndUpdate(ctx, filter, bson.M{
		"$inc": bson.M{"collectionVersion": 1},
		"$set": bson.M{"updatedAt": time.Now()},
	}).Decode(&updated)
	if err != nil {
		return 0, err
	}
	return updated.CollectionVersion + 1, nil
}

func (r *mongoCollectionRepo) FollowUser(ctx context.Context, currentUsername, targetUsername string) error {
	coll := r.db.Collection(mongodb.CollectionUsers)

	currRegex := bson.M{"$regex": fmt.Sprintf("^%s$", regexp.QuoteMeta(strings.TrimSpace(currentUsername))), "$options": "i"}
	targetRegex := bson.M{"$regex": fmt.Sprintf("^%s$", regexp.QuoteMeta(strings.TrimSpace(targetUsername))), "$options": "i"}

	// Self-heal: ensure following and followers are arrays if stored as null or missing
	_, _ = coll.UpdateOne(ctx, bson.M{"username": currRegex, "following": bson.M{"$type": "null"}}, bson.M{"$set": bson.M{"following": []string{}}})
	_, _ = coll.UpdateOne(ctx, bson.M{"username": targetRegex, "followers": bson.M{"$type": "null"}}, bson.M{"$set": bson.M{"followers": []string{}}})

	// Add target to current user's following list
	_, err := coll.UpdateOne(ctx, bson.M{"username": currRegex}, bson.M{
		"$addToSet": bson.M{"following": targetUsername},
		"$set":      bson.M{"updatedAt": time.Now()},
	})
	if err != nil {
		return err
	}

	// Add current user to target's followers list
	_, err = coll.UpdateOne(ctx, bson.M{"username": targetRegex}, bson.M{
		"$addToSet": bson.M{"followers": currentUsername},
		"$set":      bson.M{"updatedAt": time.Now()},
	})
	return err
}

func (r *mongoCollectionRepo) UnfollowUser(ctx context.Context, currentUsername, targetUsername string) error {
	coll := r.db.Collection(mongodb.CollectionUsers)

	currRegex := bson.M{"$regex": fmt.Sprintf("^%s$", regexp.QuoteMeta(strings.TrimSpace(currentUsername))), "$options": "i"}
	targetRegex := bson.M{"$regex": fmt.Sprintf("^%s$", regexp.QuoteMeta(strings.TrimSpace(targetUsername))), "$options": "i"}

	_, err := coll.UpdateOne(ctx, bson.M{"username": currRegex}, bson.M{
		"$pull": bson.M{"following": targetUsername},
		"$set":  bson.M{"updatedAt": time.Now()},
	})
	if err != nil {
		return err
	}

	_, err = coll.UpdateOne(ctx, bson.M{"username": targetRegex}, bson.M{
		"$pull": bson.M{"followers": currentUsername},
		"$set":  bson.M{"updatedAt": time.Now()},
	})
	return err
}

func (r *mongoCollectionRepo) GetFollowers(ctx context.Context, username string) ([]string, error) {
	user, err := r.GetUser(ctx, username)
	if err != nil {
		return nil, err
	}
	if user.Followers == nil {
		return []string{}, nil
	}
	return user.Followers, nil
}

func (r *mongoCollectionRepo) GetFollowing(ctx context.Context, username string) ([]string, error) {
	user, err := r.GetUser(ctx, username)
	if err != nil {
		return nil, err
	}
	if user.Following == nil {
		return []string{}, nil
	}
	return user.Following, nil
}

func (r *mongoCollectionRepo) AddFavoritePerson(ctx context.Context, userID string, person any) error {
	coll := r.db.Collection(mongodb.CollectionUsers)
	filter := bson.M{}
	if objID, ok := parseObjectIDOrUsername(userID); ok {
		filter["_id"] = objID
	} else {
		filter["username"] = userID
	}

	_, err := coll.UpdateOne(ctx, filter, bson.M{
		"$addToSet": bson.M{"favoritePeople": person},
		"$set":      bson.M{"updatedAt": time.Now()},
	})
	return err
}

func (r *mongoCollectionRepo) RemoveFavoritePerson(ctx context.Context, userID string, personID int) error {
	coll := r.db.Collection(mongodb.CollectionUsers)
	filter := bson.M{}
	if objID, ok := parseObjectIDOrUsername(userID); ok {
		filter["_id"] = objID
	} else {
		filter["username"] = userID
	}

	_, err := coll.UpdateOne(ctx, filter, bson.M{
		"$pull": bson.M{
			"favoritePeople": bson.M{
				"id": bson.M{
					"$in": []any{personID, float64(personID), int32(personID), int64(personID), fmt.Sprintf("%d", personID)},
				},
			},
		},
		"$set": bson.M{"updatedAt": time.Now()},
	})
	return err
}

func (r *mongoCollectionRepo) SetFavoritePrivacy(ctx context.Context, userID string, isPublic bool) error {
	coll := r.db.Collection(mongodb.CollectionUsers)
	filter := bson.M{}
	if objID, ok := parseObjectIDOrUsername(userID); ok {
		filter["_id"] = objID
	} else {
		filter["username"] = userID
	}

	_, err := coll.UpdateOne(ctx, filter, bson.M{
		"$set": bson.M{
			"favoritePeoplePublic": isPublic,
			"updatedAt":            time.Now(),
		},
	})
	return err
}

func (r *mongoCollectionRepo) userFilter(userID string) bson.M {
	if objID, ok := parseObjectIDOrUsername(userID); ok {
		return bson.M{"_id": objID}
	}
	return bson.M{"username": userID}
}

func (r *mongoCollectionRepo) AddFavoriteList(ctx context.Context, userID string, list any) error {
	coll := r.db.Collection(mongodb.CollectionUsers)
	filter := r.userFilter(userID)
	if item, ok := list.(map[string]any); ok {
		if key, _ := item["key"].(string); key != "" {
			_, _ = coll.UpdateOne(ctx, filter, bson.M{"$pull": bson.M{"favoriteLists": bson.M{"key": key}}})
		}
	}
	_, err := coll.UpdateOne(ctx, filter, bson.M{
		"$addToSet": bson.M{"favoriteLists": list},
		"$set":      bson.M{"updatedAt": time.Now()},
	})
	return err
}

func (r *mongoCollectionRepo) RemoveFavoriteList(ctx context.Context, userID, key string) error {
	coll := r.db.Collection(mongodb.CollectionUsers)
	_, err := coll.UpdateOne(ctx, r.userFilter(userID), bson.M{
		"$pull": bson.M{"favoriteLists": bson.M{"key": key}},
		"$set":  bson.M{"updatedAt": time.Now()},
	})
	return err
}

func (r *mongoCollectionRepo) SetFavoriteListsPrivacy(ctx context.Context, userID string, isPublic bool) error {
	coll := r.db.Collection(mongodb.CollectionUsers)
	_, err := coll.UpdateOne(ctx, r.userFilter(userID), bson.M{
		"$set": bson.M{
			"favoriteListsPublic": isPublic,
			"updatedAt":           time.Now(),
		},
	})
	return err
}

func (r *mongoCollectionRepo) GetPublishedCollections(ctx context.Context) ([]map[string]any, error) {
	coll := r.db.Collection(mongodb.CollectionUsers)
	pipeline := mongo.Pipeline{
		bson.D{{Key: "$unwind", Value: "$collections"}},
		bson.D{{Key: "$match", Value: bson.M{"collections.isPublished": true}}},
		bson.D{{Key: "$project", Value: bson.M{
			"username":   1,
			"avatar":     1,
			"admin":      1,
			"collection": "$collections",
		}}},
	}

	cursor, err := coll.Aggregate(ctx, pipeline)
	if err != nil {
		return nil, err
	}
	defer cursor.Close(ctx)

	var results []map[string]any
	if err := cursor.All(ctx, &results); err != nil {
		return nil, err
	}
	return results, nil
}
