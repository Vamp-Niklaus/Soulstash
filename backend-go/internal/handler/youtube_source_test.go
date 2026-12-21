package handler

import (
	"testing"

	"soulstash/internal/platform/youtube"
)

func TestSameLengthPrefersHigherRealQuality(t *testing.T) {
	candidates := []*youtubeCandidate{
		{
			video: youtube.Video{
				ID:              "tM_8L85lVu4",
				Title:           "Gangaajal Full Movie HD Ajay Devgn",
				Channel:         "All TIME HITS",
				Seconds:         8916,
				QualityChecked:  true,
				MaxQuality:      360,
				QualityCount:    3,
				EmbedChecked:    true,
				PlayableInEmbed: true,
			},
			baseScore: 148, // Higher initial query/title score
		},
		{
			video: youtube.Video{
				ID:              "Hv00tgbOmDc",
				Title:           "Gangaajal Full Movie HD Ajay Devgn",
				Channel:         "Reynard",
				Seconds:         8916,
				QualityChecked:  true,
				MaxQuality:      720,
				QualityCount:    5,
				EmbedChecked:    true,
				PlayableInEmbed: true,
			},
			baseScore: 140, // Lower initial score, same exact length
		},
	}

	equalizeSameLengthScores(candidates)
	if candidates[0].baseScore != candidates[1].baseScore || candidates[0].baseScore != 148 {
		t.Fatalf("expected equalized score 148, got %.1f and %.1f", candidates[0].baseScore, candidates[1].baseScore)
	}
	best := selectBestYouTubeCandidate(candidates)
	if best == nil || best.video.ID != "Hv00tgbOmDc" {
		t.Fatalf("expected Reynard (Hv00tgbOmDc, 720p), got %+v", best)
	}
}

func TestDoesNotTrustHDInTitle(t *testing.T) {
	id := youtubeIdentity{mediaType: "movie", title: "Gangaajal", year: "2003", runtimeMinutes: 149}
	plain := youtube.Video{ID: "a", Title: "Gangaajal Full Movie", Seconds: 8916}
	clickbait := youtube.Video{ID: "b", Title: "Gangaajal Full Movie HD 1080p 4K", Seconds: 8916}
	sPlain := scoreYouTubeVideo(plain, id, 0, 5)
	sClickbait := scoreYouTubeVideo(clickbait, id, 0, 5)
	if sPlain != sClickbait {
		t.Fatalf("expected title HD/1080p/4K not to affect score: plain=%.1f clickbait=%.1f", sPlain, sClickbait)
	}
}

func TestSkipsUnembeddableVideo(t *testing.T) {
	candidates := []*youtubeCandidate{
		{
			video: youtube.Video{
				ID:              "blocked",
				Seconds:         8916,
				QualityChecked:  true,
				MaxQuality:      1080,
				QualityCount:    6,
				EmbedChecked:    true,
				PlayableInEmbed: false,
			},
			baseScore: 150,
		},
		{
			video: youtube.Video{
				ID:              "ok",
				Seconds:         8916,
				QualityChecked:  true,
				MaxQuality:      720,
				QualityCount:    5,
				EmbedChecked:    true,
				PlayableInEmbed: true,
			},
			baseScore: 150,
		},
	}
	best := selectBestYouTubeCandidate(candidates)
	if best == nil || best.video.ID != "ok" {
		t.Fatalf("expected embeddable candidate 'ok', got %+v", best)
	}
}

func TestCacheInvalidatesOldMatcherVersion(t *testing.T) {
	oldRec := map[string]any{
		"youtubeDurationSeconds": 8916,
		"youtubeTargetYear":      "2003",
		"youtubeTitle":           "Gangaajal Full Movie HD",
	}
	if isYouTubeFullSource(oldRec, 149, "movie") {
		t.Fatal("expected old cached record without youtubeMatcherVersion to be invalidated")
	}
	newRec := map[string]any{
		"youtubeMatcherVersion":  youtubeMatcherVersion,
		"youtubeDurationSeconds": 8916,
		"youtubeTargetYear":      "2003",
		"youtubeTitle":           "Gangaajal Full Movie HD",
	}
	if !isYouTubeFullSource(newRec, 149, "movie") {
		t.Fatal("expected v2 cached record to be accepted")
	}
}
