package api

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// trashDup trashes path through the duplicates endpoint and returns the trash
// path the response names.
func trashDup(t *testing.T, doit func(body string) (int, []byte), path string) string {
	t.Helper()
	code, body := doit(`{"path":"` + path + `"}`)
	if code != 200 {
		t.Fatalf("trash %s: %d %s", path, code, body)
	}
	var out DuplicateTrashResponse
	if err := json.Unmarshal(body, &out); err != nil || out.Status != "ok" || out.TrashPath == "" {
		t.Fatalf("trash response: %s", body)
	}
	return out.TrashPath
}

func readOr(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		return "<missing>"
	}
	return string(b)
}

// A copy of the same name already in the trash gives the new one a " (2)" on
// disk. Undoing the second trash must bring back that copy under its own name,
// content and sidecar included, not the older one and not "Name (2).mkv".
func TestRestoreSecondCopyOfTheSameNameKeepsItsName(t *testing.T) {
	mux, s, admin := setupAiTest(t, nil)
	dir := filepath.Join(s.DownloadRoot, "Show", "Season 01")
	put := func(name, body string) {
		t.Helper()
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	doit := func(body string) (int, []byte) {
		rec := doReq(mux, "POST", "/api/suggestions/duplicates/trash", body, admin)
		return rec.Code, rec.Body.Bytes()
	}
	video, sub := filepath.Join(dir, "Show - S01E01.mkv"), filepath.Join(dir, "Show - S01E01.en.srt")

	put("Show - S01E01.mkv", "first")
	put("Show - S01E01.en.srt", "subs first")
	first := trashDup(t, doit, video)
	put("Show - S01E01.mkv", "second")
	put("Show - S01E01.en.srt", "subs second")
	second := trashDup(t, doit, video)
	if first == second || !strings.Contains(filepath.Base(second), "(2)") {
		t.Fatalf("paths: %q then %q, want the second suffixed", first, second)
	}

	// the list names both by what the user knows
	rec := doReq(mux, "GET", "/api/trash", "", admin)
	var list []TrashEntry
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil || len(list) != 2 {
		t.Fatalf("list: %s", rec.Body)
	}
	for _, e := range list {
		if e.Name != "Show - S01E01.mkv" || e.Files != 2 || (e.Path != first && e.Path != second) {
			t.Errorf("entry %+v, want original name and a video with its sidecar", e)
		}
	}

	// undo of the second trash: that copy, under its own name
	rec = doReq(mux, "POST", "/api/trash/restore", `{"path":"`+second+`"}`, admin)
	if rec.Code != 200 {
		t.Fatalf("restore second: %d %s", rec.Code, rec.Body)
	}
	if got := readOr(t, video); got != "second" {
		t.Errorf("restored video = %q, want second", got)
	}
	if got := readOr(t, sub); got != "subs second" {
		t.Errorf("restored sidecar = %q, want subs second", got)
	}
	if _, err := os.Stat(filepath.Join(dir, "Show - S01E01 (2).mkv")); err == nil {
		t.Error("restored under the suffixed name")
	}

	// the older copy now has its name taken: 409, nothing moves, nothing lost
	rec = doReq(mux, "POST", "/api/trash/restore", `{"path":"`+first+`"}`, admin)
	if rec.Code != 409 || !strings.Contains(rec.Body.String(), "Show - S01E01.mkv") {
		t.Fatalf("restore first: %d %s, want 409 naming the target", rec.Code, rec.Body)
	}
	if got := readOr(t, video); got != "second" {
		t.Errorf("video overwritten: %q", got)
	}
	if got := readOr(t, first); got != "first" {
		t.Errorf("older copy moved or lost: %q", got)
	}
	if got := readOr(t, strings.TrimSuffix(first, ".mkv")+".en.srt"); got != "subs first" {
		t.Errorf("older sidecar moved or lost: %q", got)
	}
}

// A sidecar in the way blocks the restore too, and the video stays put.
func TestRestoreRefusedWhenASidecarTargetIsTaken(t *testing.T) {
	mux, s, admin := setupAiTest(t, nil)
	dir := filepath.Join(s.DownloadRoot, "Show")
	writeFiles(t, dir, map[string]int64{"Show - 01.mkv": 4, "Show - 01.srt": 2})
	trash, err := s.trashPath(filepath.Join(dir, "Show - 01.mkv"), trashWhy{Reason: "duplicate"})
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, dir, map[string]int64{"Show - 01.srt": 7})
	rec := doReq(mux, "POST", "/api/trash/restore", `{"path":"`+trash+`"}`, admin)
	if rec.Code != 409 || !strings.Contains(rec.Body.String(), "Show - 01.srt") {
		t.Fatalf("restore: %d %s, want 409 naming the sidecar", rec.Code, rec.Body)
	}
	if _, err := os.Stat(trash); err != nil {
		t.Error("the video moved although a sidecar was blocked")
	}
}

// A folder trashed twice comes back as its own name too.
func TestRestoreSecondFolderOfTheSameName(t *testing.T) {
	mux, s, admin := setupAiTest(t, nil)
	show := filepath.Join(s.DownloadRoot, "Show")
	season := filepath.Join(show, "Season 01")
	doit := func(body string) (int, []byte) {
		rec := doReq(mux, "POST", "/api/suggestions/duplicates/trash", body, admin)
		return rec.Code, rec.Body.Bytes()
	}
	var trashed []string
	for _, body := range []string{"first", "second"} {
		if err := os.MkdirAll(season, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(season, "ep.mkv"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		trashed = append(trashed, trashDup(t, doit, season))
	}
	if rec := doReq(mux, "POST", "/api/trash/restore", `{"path":"`+trashed[1]+`"}`, admin); rec.Code != 200 {
		t.Fatalf("restore: %d %s", rec.Code, rec.Body)
	}
	if got := readOr(t, filepath.Join(season, "ep.mkv")); got != "second" {
		t.Errorf("restored folder holds %q, want second", got)
	}
	if rec := doReq(mux, "POST", "/api/trash/restore", `{"path":"`+trashed[0]+`"}`, admin); rec.Code != 409 {
		t.Errorf("older folder: %d %s, want 409", rec.Code, rec.Body)
	}
	if got := readOr(t, filepath.Join(trashed[0], "ep.mkv")); got != "first" {
		t.Errorf("older folder disturbed: %q", got)
	}
}

// Rows written before the column existed (empty name) restore under the name
// they have on disk, and a stored name that is not a plain base name is
// never put into a path.
func TestRestoreOldAndHostileNames(t *testing.T) {
	mux, s, admin := setupAiTest(t, nil)
	dir := filepath.Join(s.DownloadRoot, "Show")
	td := filepath.Join(dir, trashDir)
	if err := os.MkdirAll(td, 0o755); err != nil {
		t.Fatal(err)
	}
	for i, tc := range []struct{ disk, stored string }{
		{"Old.mkv", ""},
		{"Dots.mkv", ".."},
		{"One.mkv", "."},
		{"Slash.mkv", "../escape.mkv"},
		{"Nested.mkv", "sub/Nested.mkv"},
		{"Back.mkv", `..\back.mkv`},
	} {
		p := filepath.Join(td, tc.disk)
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := s.DB.Exec(`INSERT INTO trash_files (path, trashed_at, orig_name) VALUES (?, ?, ?)`, p, 100+i, tc.stored); err != nil {
			t.Fatal(err)
		}
		rec := doReq(mux, "POST", "/api/trash/restore", `{"path":"`+p+`"}`, admin)
		if rec.Code != 200 {
			t.Fatalf("%q: %d %s", tc.stored, rec.Code, rec.Body)
		}
		if _, err := os.Stat(filepath.Join(dir, tc.disk)); err != nil {
			t.Errorf("%q: not restored under its on-disk name: %v", tc.stored, err)
		}
	}
	if _, err := os.Stat(filepath.Join(s.DownloadRoot, "escape.mkv")); err == nil {
		t.Error("a hostile name escaped the folder")
	}
}

// An upgrade moves the old copy aside the same way, and keeps its name.
func TestTrashRecordsTheOriginalNameOfEveryRow(t *testing.T) {
	_, s, _ := setupAiTest(t, nil)
	dir := filepath.Join(s.DownloadRoot, "Show")
	for i := 0; i < 2; i++ {
		writeFiles(t, dir, map[string]int64{"Show - S01E01.mkv": 3, "Show - S01E01.srt": 1})
		if _, err := s.trashPath(filepath.Join(dir, "Show - S01E01.mkv"), trashWhy{Reason: "duplicate"}); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := s.DB.Query(`SELECT path, orig_name FROM trash_files`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		var p, name string
		if err := rows.Scan(&p, &name); err != nil {
			t.Fatal(err)
		}
		n++
		if name != "Show - S01E01.mkv" && name != "Show - S01E01.srt" {
			t.Errorf("row %s: orig_name %q", p, name)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if n != 4 {
		t.Errorf("rows = %d, want 4", n)
	}
}
