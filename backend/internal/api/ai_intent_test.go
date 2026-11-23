package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/ch4d1/weebsync/internal/anilist"
	"github.com/ch4d1/weebsync/internal/db"
)

// intentSetup is setupAiTest with the AI endpoint pointed at a server that
// fails the test when it is hit: an intent chain makes no model request.
func intentSetup(t *testing.T) (*http.ServeMux, *Server, *http.Cookie) {
	t.Helper()
	mux, s, c := setupAiTest(t, nil)
	if _, err := s.DB.Exec(`UPDATE users SET email = 'chisato@da.jp' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	trap := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("model endpoint hit: %s", r.URL.Path)
		http.Error(w, "no model on this path", 500)
	}))
	t.Cleanup(trap.Close)
	db.SetSetting(s.DB, "ai_base_url", trap.URL+"/v1")
	db.SetSetting(s.DB, "ai_model", "fake")
	return mux, s, c
}

func intentChat(t *testing.T, mux *http.ServeMux, c *http.Cookie, intent string) []map[string]any {
	t.Helper()
	body := `{"messages":[{"role":"user","content":"hello"}],"intent":` + intent + `}`
	rec := doReq(mux, "POST", "/api/ai/chat", body, c)
	if rec.Code != 200 {
		t.Fatalf("chat: %d %s", rec.Code, rec.Body)
	}
	return events(t, rec.Body.String())
}

func deltaText(evs []map[string]any) string {
	var sb strings.Builder
	for _, e := range evs {
		if e["type"] == "delta" {
			sb.WriteString(e["text"].(string))
		}
	}
	return sb.String()
}

func TestAiIntentListSyncs(t *testing.T) {
	mux, s, c := intentSetup(t)
	evs := intentChat(t, mux, c, `{"kind":"list_syncs"}`)
	if got := types(evs); got != "tool,tool_done,delta,done" || !strings.Contains(deltaText(evs), "no auto-syncs") {
		t.Fatalf("empty: %s / %q", got, deltaText(evs))
	}
	if evs[0]["name"] != "my_watches" {
		t.Errorf("tool: %v", evs[0])
	}

	for i := 0; i < 25; i++ {
		if _, err := s.DB.Exec(`INSERT INTO watches (user_id, server_id, remote_path, local_path, title_override) VALUES (1, 1, ?, '/lib', ?)`,
			fmt.Sprintf("/anime/Show %02d", i), fmt.Sprintf("Show %02d", i)); err != nil {
			t.Fatal(err)
		}
	}
	evs = intentChat(t, mux, c, `{"kind":"list_syncs"}`)
	txt := deltaText(evs)
	if got := types(evs); got != "tool,tool_done,delta,done" || !strings.Contains(txt, "25 auto-syncs") ||
		!strings.Contains(txt, "Show 19") || strings.Contains(txt, "Show 20") || !strings.Contains(txt, "+5 more") {
		t.Fatalf("capped: %s / %q", got, txt)
	}

	// German addresses the user informally
	if _, err := s.DB.Exec(`UPDATE users SET locale = 'de' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	txt = deltaText(intentChat(t, mux, c, `{"kind":"list_syncs"}`))
	if !strings.Contains(txt, "Du hast 25 Auto-Syncs") || !strings.Contains(txt, "+5 weitere") || strings.Contains(txt, "Sie") {
		t.Errorf("german: %q", txt)
	}
}

func TestAiIntentHave(t *testing.T) {
	mux, s, c := intentSetup(t)
	evs := intentChat(t, mux, c, `{"kind":"have","title":"Frieren"}`)
	if got := types(evs); got != "tool,tool_done,delta,done" || !strings.Contains(deltaText(evs), "Frieren is not in your library") {
		t.Fatalf("none: %s / %q", got, deltaText(evs))
	}
	if evs[0]["name"] != "library" {
		t.Errorf("tool: %v", evs[0])
	}
	if _, err := s.DB.Exec(`INSERT INTO catalog_variants (server_id, folder, res_rank, show_key, season) VALUES (0, '/lib/Anime/Frieren/Season 1', 1080, 'tvdb:1', 1)`); err != nil {
		t.Fatal(err)
	}
	evs = intentChat(t, mux, c, `{"kind":"have","title":" Frieren\n"}`)
	txt := deltaText(evs)
	if got := types(evs); got != "tool,tool_done,delta,done" || !strings.Contains(txt, "Frieren/Season 1 (season 1, 1080p)") || strings.Contains(txt, "/lib") {
		t.Fatalf("found: %s / %q", got, txt)
	}
}

func TestAiIntentAddSync(t *testing.T) {
	mux, s, c := intentSetup(t)
	evs := intentChat(t, mux, c, `{"kind":"add_sync","title":"Frieren"}`)
	if got := types(evs); got != "tool,tool_done,tool,proposal,tool_done,delta,done" {
		t.Fatalf("event order %s", got)
	}
	if evs[0]["name"] != "search_remote" || evs[2]["name"] != "propose" {
		t.Errorf("tools: %v %v", evs[0], evs[2])
	}
	p := evs[3]
	if p["kind"] != "watch" || p["remotePath"] != "/anime/Frieren" || p["fields"].(map[string]any)["titleOverride"] != "Frieren" {
		t.Errorf("proposal: %v", p)
	}
	txt := deltaText(evs)
	if !strings.Contains(txt, "card") || !strings.Contains(txt, "Confirm") || strings.Contains(strings.ToLower(txt), "created") {
		t.Errorf("text: %q", txt)
	}
	// nothing was written
	var n int
	if err := s.DB.QueryRow(`SELECT COUNT(*) FROM watches`).Scan(&n); err != nil || n != 0 {
		t.Errorf("watches written: %d %v", n, err)
	}

	// an unknown title yields no proposal and says so
	evs = intentChat(t, mux, c, `{"kind":"add_sync","title":"Nonexistent Synthetic Title"}`)
	if got := types(evs); got != "tool,tool_done,delta,done" || !strings.Contains(deltaText(evs), "found nothing on your servers for Nonexistent Synthetic Title") {
		t.Errorf("unknown: %s / %q", got, deltaText(evs))
	}
}

func TestAiIntentSeasonNew(t *testing.T) {
	mux, s, c := intentSetup(t)
	season, year := animeSeason(time.Now())
	mk := func(id int, title string, score int) anilist.Media {
		m := anilist.Media{ID: id, Status: "RELEASING", Schema: anilist.MediaSchema, SeasonYear: year, AverageScore: score}
		m.Title.Romaji = title
		return m
	}
	list := []anilist.Media{
		mk(1, "Alpha Show", 70), mk(2, "Bravo Show", 90), mk(3, "Charlie Show", 85),
		mk(4, "Delta Show", 80), mk(5, "Echo Show", 60),
	}
	payload, _ := json.Marshal(list)
	s.cacheSet(fmt.Sprintf("season:%s:%d", season, year), string(payload))
	for _, m := range list {
		p, _ := json.Marshal(m)
		s.cacheSet(fmt.Sprintf("media:%d", m.ID), string(p))
	}
	// Bravo is the best scored but already has an auto-sync
	if _, err := s.DB.Exec(`INSERT INTO watches (user_id, server_id, remote_path, local_path, title_override) VALUES (1, 1, '/anime/Bravo Show', '/lib', 'Bravo Show')`); err != nil {
		t.Fatal(err)
	}
	evs := intentChat(t, mux, c, `{"kind":"season_new"}`)
	if got := types(evs); got != "tool,tool_done,tool,cards,tool_done,delta,done" {
		t.Fatalf("event order %s", got)
	}
	if evs[0]["name"] != "seasonal" || evs[2]["name"] != "recommend" {
		t.Errorf("tools: %v %v", evs[0], evs[2])
	}
	cards := evs[3]["cards"].([]any)
	var ids []float64
	for _, cd := range cards {
		ids = append(ids, cd.(map[string]any)["media"].(map[string]any)["id"].(float64))
	}
	if len(ids) != 3 || ids[0] != 3 || ids[1] != 4 || ids[2] != 1 {
		t.Errorf("picks: %v", ids)
	}
	if txt := deltaText(evs); !strings.Contains(txt, "Charlie Show, Delta Show, Alpha Show") || strings.Contains(txt, "Bravo") {
		t.Errorf("text: %q", txt)
	}
}

// Anything the server cannot vouch for is ignored: the model gets the
// request, and the chain never runs.
func TestAiIntentInvalidFallsThrough(t *testing.T) {
	for _, intent := range []string{
		`{"kind":"other"}`,
		`{"kind":"other","title":"Frieren"}`,
		`{"kind":"delete_everything","title":"Frieren"}`,
		`{"kind":""}`,
		`{"kind":"have"}`,
		`{"kind":"have","title":"  \n "}`,
		`{"kind":"add_sync","title":""}`,
		`{"kind":"add_sync","title":"Frieren; drop table"}`,
		`{"kind":"have","title":"a;b"}`,
	} {
		fp := newFakeProvider(t, fakeReply{text: "From the model."})
		mux, s, c := setupAiTest(t, fp)
		if _, err := s.DB.Exec(`UPDATE users SET email = 'chisato@da.jp' WHERE id = 1`); err != nil {
			t.Fatal(err)
		}
		evs := intentChat(t, mux, c, intent)
		if got := types(evs); got != "delta,delta,done" || fp.round.Load() != 1 {
			t.Errorf("%s: events %s, model rounds %d", intent, got, fp.round.Load())
		}
	}
}

func TestAiIntentValid(t *testing.T) {
	long := strings.Repeat("ä", 300)
	got := (&aiIntent{Kind: "have", Title: " Fri\x00er\ten\u0085 " + long}).valid()
	if got == nil || strings.ContainsAny(got.Title, "\x00\t\u0085") || !strings.HasPrefix(got.Title, "Fri er en ") || len([]rune(got.Title)) != aiIntentTitleMax {
		t.Errorf("cleaned: %+v", got)
	}
	// control, format and separator characters become one space
	got = (&aiIntent{Kind: "have", Title: "Frieren\nSeason‮ 2​ x y"}).valid()
	if got == nil || got.Title != "Frieren Season 2 x y" {
		t.Errorf("separators: %+v", got)
	}
	if got := (&aiIntent{Kind: "have", Title: "​‮ \n"}).valid(); got != nil {
		t.Errorf("invisible-only title: %+v", got)
	}
	// ';' counts wherever it is, also past the length cap
	if got := (&aiIntent{Kind: "have", Title: strings.Repeat("a", 250) + ";"}).valid(); got != nil {
		t.Errorf("semicolon past the cap: %+v", got)
	}
	if got := (*aiIntent)(nil).valid(); got != nil {
		t.Errorf("nil intent: %+v", got)
	}
	// the classifier's title is irrelevant to chains that take none, but
	// still has to be clean
	if got := (&aiIntent{Kind: "list_syncs", Title: "x;y"}).valid(); got != nil {
		t.Errorf("semicolon: %+v", got)
	}
	if got := (&aiIntent{Kind: "season_new"}).valid(); got == nil || got.Title != "" {
		t.Errorf("season_new: %+v", got)
	}
}

func TestAiSystemPromptGermanIsInformal(t *testing.T) {
	_, s, _ := setupAiTest(t, nil)
	if _, err := s.DB.Exec(`UPDATE users SET email = 'chisato@da.jp' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	en := s.aiSystemPrompt(1)
	if strings.Contains(en, `"du"`) || !strings.Contains(en, "Answer in English") {
		t.Errorf("english prompt: %s", en)
	}
	if _, err := s.DB.Exec(`UPDATE users SET locale = 'de' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	de := s.aiSystemPrompt(1)
	if !strings.Contains(de, "Answer in German") || !strings.Contains(de, `informally with "du"`) || !strings.Contains(de, `never "Sie"`) {
		t.Errorf("german prompt lacks the du rule: %s", de)
	}
	if !strings.Contains(de, "Never say something was created, added, set up or recommended unless the matching tool call succeeded") {
		t.Errorf("prompt lacks the no-false-claims rule")
	}
}
