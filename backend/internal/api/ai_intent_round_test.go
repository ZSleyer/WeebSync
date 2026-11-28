package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// A body whose intent has the wrong shape still decodes: the intent is just
// invalid and the model answers.
func TestAiIntentMalformedFallsThrough(t *testing.T) {
	for _, intent := range []string{
		`null`, `"have"`, `5`, `[]`, `{"kind":5}`, `{"kind":"have","title":[]}`, `{"kind":["have"],"title":"x"}`,
		`{"kind":"have","title":"` + strings.Repeat("x", 3000) + `;"}`,
	} {
		fp := newFakeProvider(t, fakeReply{text: "From the model."})
		mux, s, c := setupAiTest(t, fp)
		mustExec(t, s.DB, `UPDATE users SET email = 'chisato@da.jp' WHERE id = 1`)
		evs := intentChat(t, mux, c, intent)
		if got := types(evs); got != "delta,delta,done" || fp.round.Load() != 1 {
			t.Errorf("%.40s: events %s, model rounds %d", intent, got, fp.round.Load())
		}
	}
}

// A valid intent needs no model: a non-default model is not looked up (the
// trap server fails the test on any request) and the chain runs.
func TestAiIntentSkipsModelCheck(t *testing.T) {
	mux, _, c := intentSetup(t)
	rec := doReq(mux, "POST", "/api/ai/chat", `{"model":"gone","messages":[{"role":"user","content":"x"}],"intent":{"kind":"list_syncs"}}`, c)
	if rec.Code != 200 {
		t.Fatalf("chat: %d %s", rec.Code, rec.Body)
	}
	if got := types(events(t, rec.Body.String())); got != "tool,tool_done,delta,done" {
		t.Errorf("events %s", got)
	}
}

// flushProbe runs a hook at every flush of the stream, that is while the
// answer is still being written.
type flushProbe struct {
	*httptest.ResponseRecorder
	onFlush func()
}

func (p *flushProbe) Flush() {
	p.onFlush()
	p.ResponseRecorder.Flush()
}

// The chain takes no follow-ups, so the steer slot stays closed while it
// streams and the client sends a follow-up as a new message. The model path
// is the control: there the slot is open.
func TestAiIntentLeavesSteerClosed(t *testing.T) {
	probe := func(mux *http.ServeMux, s *Server, c *http.Cookie, body string) (queued int) {
		req := httptest.NewRequest("POST", "/api/ai/chat", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(setupTokenHeader, testSetupToken)
		req.AddCookie(c)
		w := &flushProbe{ResponseRecorder: httptest.NewRecorder()}
		w.onFlush = func() {
			if s.aiSteerPush(1, "and then?") {
				queued++
			}
		}
		mux.ServeHTTP(w, req)
		return queued
	}
	mux, s, c := intentSetup(t)
	if n := probe(mux, s, c, `{"messages":[{"role":"user","content":"x"}],"intent":{"kind":"list_syncs"}}`); n != 0 {
		t.Errorf("steer queued %d times during the chain", n)
	}
	fp := newFakeProvider(t, fakeReply{text: "From the model."}, fakeReply{text: "Again."})
	mux, s, c = setupAiTest(t, fp)
	mustExec(t, s.DB, `UPDATE users SET email = 'chisato@da.jp' WHERE id = 1`)
	if n := probe(mux, s, c, `{"messages":[{"role":"user","content":"x"}]}`); n == 0 {
		t.Error("control: the model path never had an open steer slot")
	}
}

func TestAiIntentAddSyncTriesNextFolder(t *testing.T) {
	mux, s, c := intentSetup(t)
	for _, q := range []string{
		`INSERT INTO remote_index (server_id, path, parent, name, is_dir) VALUES (1, '/anime/Frieren Second', '/anime', 'Frieren Second', 1)`,
		// the first hit (by name) already has an auto-sync
		`INSERT INTO watches (user_id, server_id, remote_path, local_path, title_override) VALUES (1, 1, '/anime/Frieren', '/lib', 'Frieren')`,
	} {
		if _, err := s.DB.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	evs := intentChat(t, mux, c, `{"kind":"add_sync","title":"Frieren"}`)
	if got := types(evs); got != "tool,tool_done,tool,tool_done,tool,proposal,tool_done,delta,done" {
		t.Fatalf("event order %s", got)
	}
	if evs[5]["remotePath"] != "/anime/Frieren Second" {
		t.Errorf("proposal: %v", evs[5])
	}

	// every hit refused: a localized reason, not the raw one
	if _, err := s.DB.Exec(`INSERT INTO watches (user_id, server_id, remote_path, local_path, title_override) VALUES (1, 1, '/anime/Frieren Second', '/lib', 'F2')`); err != nil {
		t.Fatal(err)
	}
	evs = intentChat(t, mux, c, `{"kind":"add_sync","title":"Frieren"}`)
	txt := deltaText(evs)
	if strings.Contains(types(evs), "proposal") || txt != "You already have an auto-sync for that folder." {
		t.Errorf("refused: %s / %q", types(evs), txt)
	}
	if _, err := s.DB.Exec(`UPDATE users SET locale = 'de' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	if txt := deltaText(intentChat(t, mux, c, `{"kind":"add_sync","title":"Frieren"}`)); txt != "Für diesen Ordner hast du schon einen Auto-Sync." {
		t.Errorf("german refusal: %q", txt)
	}
}

func TestRefusalKey(t *testing.T) {
	for reason, want := range map[string]string{
		"an auto-sync for that folder already exists":           "ai.intent.refusedExists",
		"unknown ref; take one from search_remote":              "ai.intent.refusedGone",
		"server not found":                                      "ai.intent.refusedGone",
		"that folder does not exist in the index of srv; use x": "ai.intent.refusedGone",
		`that folder is matched to "A", not to "B"`:             "ai.intent.refusedMismatch",
		"db error": "ai.intent.refused",
		"":         "ai.intent.refused",
	} {
		if got := refusalKey(reason); got != want {
			t.Errorf("%q: %s, want %s", reason, got, want)
		}
		for _, loc := range []string{"en", "de"} {
			if tr(loc, want) == want {
				t.Errorf("%s has no %s text", want, loc)
			}
		}
	}
}

// One auto-sync reads "1 auto-sync", and a non-admin gets the same chain.
func TestAiIntentSingularAndNonAdmin(t *testing.T) {
	mux, s, c := intentSetup(t)
	if _, err := s.DB.Exec(`UPDATE users SET is_admin = 0 WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(`INSERT INTO watches (user_id, server_id, remote_path, local_path, title_override) VALUES (1, 1, '/anime/Frieren', '/lib', 'Frieren')`); err != nil {
		t.Fatal(err)
	}
	if txt := deltaText(intentChat(t, mux, c, `{"kind":"list_syncs"}`)); txt != "You have 1 auto-sync: Frieren." {
		t.Errorf("en: %q", txt)
	}
	if _, err := s.DB.Exec(`UPDATE users SET locale = 'de' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	if txt := deltaText(intentChat(t, mux, c, `{"kind":"list_syncs"}`)); txt != "Du hast 1 Auto-Sync: Frieren." {
		t.Errorf("de: %q", txt)
	}
}
