package handler

import (
	"testing"
	"time"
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
