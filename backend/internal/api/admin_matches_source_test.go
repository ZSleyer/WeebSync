package api

import (
	"fmt"
	"net/http"
	"net/url"
	"testing"
)

// The matching page of one server and source asked for every source's rows and
// showed a wrong total. A present source narrows the rows and the count alike.
func TestAdminMatchesFilterBySource(t *testing.T) {
	mux, s, adminC, _ := setupAdminTest(t)
	res, _ := s.DB.Exec(`INSERT INTO servers (user_id, name, protocol, host, port, username, secret_enc, root_path)
		VALUES (1, 'dev', 'sftp', 'example.com', 22, 'u', X'', '/r')`)
	serverID, _ := res.LastInsertId()
	for _, m := range []struct {
		folder, source string
		mediaID        int
	}{
		{"/r/A", "anilist", 0},
		{"/r/B", "tmdb:tv", 7},
		{"/r/C", "anilist", 9},
		{"/r/Show", "tmdb:tv", 0},
	} {
		s.DB.Exec(`INSERT INTO catalog_matches (server_id, folder, media_id, manual, source) VALUES (?, ?, ?, 0, ?)`,
			serverID, m.folder, m.mediaID, m.source)
	}
	base := fmt.Sprintf("/api/admin/matches?serverId=%d", serverID)

	rec := doReq(mux, "GET", base, "", adminC)
	if rec.Code != http.StatusOK || !jsonHas(rec.Body.Bytes(), `"total":4`) {
		t.Fatalf("no source: %d %s, want every row", rec.Code, rec.Body)
	}
	rec = doReq(mux, "GET", base+"&source=anilist", "", adminC)
	if !jsonHas(rec.Body.Bytes(), `"total":2`) || jsonHas(rec.Body.Bytes(), `/r/B`) {
		t.Errorf("source=anilist: %s", rec.Body)
	}
	// the source is a value, not a pattern: ":" and a prefix must not widen it
	rec = doReq(mux, "GET", base+"&source="+url.QueryEscape("tmdb:tv"), "", adminC)
	if !jsonHas(rec.Body.Bytes(), `"total":2`) || jsonHas(rec.Body.Bytes(), `/r/A`) {
		t.Errorf("source=tmdb:tv: %s", rec.Body)
	}
	rec = doReq(mux, "GET", base+"&source=tmdb", "", adminC)
	if !jsonHas(rec.Body.Bytes(), `"total":0`) {
		t.Errorf("source=tmdb is no prefix match: %s", rec.Body)
	}
	// combined with filter and q
	rec = doReq(mux, "GET", base+"&source=anilist&filter=unmatched", "", adminC)
	if !jsonHas(rec.Body.Bytes(), `"total":1`) || !jsonHas(rec.Body.Bytes(), `"folder":"/r/A"`) {
		t.Errorf("source+filter: %s", rec.Body)
	}
	rec = doReq(mux, "GET", base+"&source="+url.QueryEscape("tmdb:tv")+"&q=Show", "", adminC)
	if !jsonHas(rec.Body.Bytes(), `"total":1`) || !jsonHas(rec.Body.Bytes(), `"folder":"/r/Show"`) {
		t.Errorf("source+q: %s", rec.Body)
	}
}
