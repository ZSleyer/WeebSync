package api

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/ch4d1/weebsync/internal/anilist"
)

// seedMatched adds a remote folder matched to a cached AniList title.
func seedMatched(t *testing.T, s *Server, id int, folder, title string) {
	t.Helper()
	mustExec(t, s.DB, `INSERT INTO remote_index (server_id, path, parent, name, is_dir) VALUES (1, ?, '/anime', ?, 1)`, "/anime/"+folder, folder)
	if title == "" {
		return
	}
	m := anilist.Media{ID: id, Status: "FINISHED", Schema: anilist.MediaSchema}
	m.Title.Romaji = title
	p, _ := json.Marshal(m)
	s.cacheSet(fmt.Sprintf("media:%d", id), string(p))
	mustExec(t, s.DB, `INSERT INTO catalog_matches (server_id, folder, source, media_id) VALUES (1, ?, 'anilist', ?)`, "/anime/"+folder, id)
}

// The user already auto-syncs "Naruto". A spin-off whose title contains it
// must not be offered under that title: the answer is that it exists.
func TestAiIntentAddSyncNeverOffersASpinOff(t *testing.T) {
	mux, s, c := intentSetup(t)
	seedMatched(t, s, 20, "Naruto", "Naruto")
	seedMatched(t, s, 34566, "Boruto - Naruto Next Generations", "Boruto: Naruto Next Generations")
	mustExec(t, s.DB, `INSERT INTO watches (user_id, server_id, remote_path, local_path, title_override) VALUES (1, 1, '/anime/Naruto', '/lib', 'Naruto')`)

	evs := intentChat(t, mux, c, `{"kind":"add_sync","title":"Naruto"}`)
	if got := types(evs); got != "tool,tool_done,tool,tool_done,delta,done" {
		t.Fatalf("event order %s", got)
	}
	if txt := deltaText(evs); txt != "You already auto-sync Naruto." {
		t.Errorf("text: %q", txt)
	}
	mustExec(t, s.DB, `UPDATE users SET locale = 'de' WHERE id = 1`)
	if txt := deltaText(intentChat(t, mux, c, `{"kind":"add_sync","title":"Naruto"}`)); txt != "Naruto synchronisierst du schon automatisch." {
		t.Errorf("german: %q", txt)
	}
}

// Unmatched folders are tried before folders matched to some other title.
func TestAiIntentAddSyncPrefersUnmatchedOverOtherTitles(t *testing.T) {
	mux, s, c := intentSetup(t)
	seedMatched(t, s, 7, "Orbit A Other", "Something Else Entirely")
	seedMatched(t, s, 0, "Orbit B Plain", "")
	evs := intentChat(t, mux, c, `{"kind":"add_sync","title":"Orbit"}`)
	if got := types(evs); got != "tool,tool_done,tool,proposal,tool_done,delta,done" {
		t.Fatalf("event order %s", got)
	}
	if evs[3]["remotePath"] != "/anime/Orbit B Plain" {
		t.Errorf("proposal: %v", evs[3])
	}
}

func TestIntentTitleIs(t *testing.T) {
	for _, c := range []struct {
		matched, title string
		want           bool
	}{
		{"Naruto", "Naruto", true},
		{"Sousou no Frieren", "sousou no frieren", true},
		{"Boruto: Naruto Next Generations", "Naruto", false},
		{"Naruto", "Naruto Shippuden", false},
		{"A", "A", false},
		{"Season 2", "Season 2", false},
		{"Anything", "!!!", false},
	} {
		if got := intentTitleIs(c.matched, c.title); got != c.want {
			t.Errorf("%q vs %q: %v", c.matched, c.title, got)
		}
	}
}

// A title that folds to (almost) nothing would match every folder: add_sync
// leaves it to the model.
func TestAiIntentTrivialAddSyncTitleFallsThrough(t *testing.T) {
	for _, title := range []string{"A", "Season 2", "!!!", "ab"} {
		fp := newFakeProvider(t, fakeReply{text: "From the model."})
		mux, s, c := setupAiTest(t, fp)
		mustExec(t, s.DB, `UPDATE users SET email = 'chisato@da.jp' WHERE id = 1`)
		evs := intentChat(t, mux, c, `{"kind":"add_sync","title":`+fmt.Sprintf("%q", title)+`}`)
		if got := types(evs); got != "delta,delta,done" || fp.round.Load() != 1 {
			t.Errorf("%q: events %s, model rounds %d", title, got, fp.round.Load())
		}
	}
	// a short title is fine for have
	if (&aiIntent{Kind: "have", Title: "A"}).valid() == nil {
		t.Error("have with a short title must stay valid")
	}
}
