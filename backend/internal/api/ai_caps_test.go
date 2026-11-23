package api

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// A long list is cut to the cap and says so, so the model does not pass a
// partial list off as the whole.
func TestAiToolCaps(t *testing.T) {
	_, s, _ := setupAiTest(t, nil)
	d := s.DB
	d.Exec(`UPDATE users SET email = 'chisato@da.jp', is_admin = 0 WHERE id = 1`)
	// another user's long list must not count toward user 1's
	d.Exec(`INSERT INTO users (id, email) VALUES (2, 'other@example.com')`)
	d.Exec(`INSERT INTO servers (id, user_id, name, protocol, host, port, username, secret_enc, root_path)
		VALUES (2, 2, 'other', 'sftp', 'h', 22, 'u', X'00', '/')`)
	for i := 0; i < aiMaxWatches+20; i++ {
		if _, err := d.Exec(`INSERT INTO watches (user_id, server_id, remote_path, local_path, title_override) VALUES (2, 2, ?, '/lib', ?)`,
			fmt.Sprintf("/x/Other %03d", i), fmt.Sprintf("Other %03d", i)); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < aiMaxWatches+5; i++ {
		if _, err := d.Exec(`INSERT INTO watches (user_id, server_id, remote_path, local_path, title_override) VALUES (1, 1, ?, '/lib', ?)`,
			fmt.Sprintf("/anime/Show %03d", i), fmt.Sprintf("Show %03d", i)); err != nil {
			t.Fatal(err)
		}
	}
	var w struct {
		Watches   []json.RawMessage `json:"watches"`
		Truncated bool              `json:"truncated"`
		Total     int               `json:"total"`
	}
	b, _ := json.Marshal(s.aiWatches(1))
	if err := json.Unmarshal(b, &w); err != nil || len(w.Watches) != aiMaxWatches || !w.Truncated || w.Total != aiMaxWatches+5 {
		t.Errorf("watches: %d truncated=%v total=%d err=%v", len(w.Watches), w.Truncated, w.Total, err)
	}
	b, _ = json.Marshal(s.aiAiring(1, 0))
	w.Watches, w.Truncated, w.Total = nil, false, 0
	if err := json.Unmarshal(b, &w); err != nil || len(w.Watches) != aiMaxAiring || !w.Truncated || w.Total != aiMaxWatches+5 {
		t.Errorf("airing: %d truncated=%v total=%d err=%v", len(w.Watches), w.Truncated, w.Total, err)
	}

	// below the cap nothing is flagged
	if _, err := d.Exec(`DELETE FROM watches WHERE user_id = 1 AND id NOT IN (SELECT id FROM watches WHERE user_id = 1 ORDER BY id LIMIT 3)`); err != nil {
		t.Fatal(err)
	}
	b, _ = json.Marshal(s.aiWatches(1))
	if strings.Contains(string(b), "truncated") || strings.Contains(string(b), "Other") {
		t.Errorf("small list flagged or leaking another user's: %s", b)
	}
	// the chip counts the real total
	big, _ := json.Marshal(map[string]any{"watches": []any{}, "truncated": true, "total": 105})
	_ = big
	if st := toolStats("my_watches", []byte(`{"watches":[{"title":"a"}],"truncated":true,"total":105}`)); st["count"] != 105 {
		t.Errorf("stats total: %v", st)
	}

	d.Exec(`INSERT INTO series (id, key, title, year) VALUES (5, 'long', 'Long Runner', 2000)`)
	d.Exec(`INSERT INTO series_provider (source, media_id, series_id) VALUES ('anilist', 1, 5)`)
	for i := 1; i <= aiMaxSeasons+4; i++ {
		d.Exec(`INSERT INTO series_seasons (series_id, season, title, source, year) VALUES (5, ?, ?, 'anilist', 2000)`, i, fmt.Sprintf("Season %d", i))
	}
	var ss struct {
		Seasons   []json.RawMessage `json:"seasons"`
		Truncated bool              `json:"truncated"`
		Total     int               `json:"total"`
	}
	b, _ = json.Marshal(s.aiSeriesSeasons(context.Background(), 1, "anilist", 1))
	if err := json.Unmarshal(b, &ss); err != nil || len(ss.Seasons) != aiMaxSeasons || !ss.Truncated || ss.Total != aiMaxSeasons+4 {
		t.Errorf("seasons: %d truncated=%v total=%d err=%v", len(ss.Seasons), ss.Truncated, ss.Total, err)
	}
}
