package api

import (
	"errors"
	"io/fs"
	"log/slog"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ch4d1/weebsync/internal/relname"

	"github.com/ch4d1/weebsync/internal/transfer"
)

// An upgrade sync fetches a better copy of an episode into the folder the old
// one lives in. The rename template rarely produces the old file's exact name
// (release names, another container, a v2 tag), so the new file would sit next
// to the old one and the library would hold the episode twice. With ReplaceOld
// set, the old copy is moved into a trash folder beside it once the new file is
// in place, and the sweep deletes it after a grace period. Moving rather than
// deleting keeps a mis-parsed name from costing a file.
const (
	trashDir = ".weebsync-trash"
	// trashTTL is how long a displaced copy stays recoverable.
	// ponytail: fixed grace period, make it a setting if anyone asks
	trashTTL = 14 * 24 * time.Hour
)

// skipTrash keeps a directory walk out of the trash folder, so a copy waiting
// to be deleted is not counted as owned, duplicated, or complete.
func skipTrash(d fs.DirEntry) error {
	if d.IsDir() && d.Name() == trashDir {
		return fs.SkipDir
	}
	return nil
}

// isTrashDir says whether a listed entry is a trash folder. The listings leave
// it out: it is the trash page's business, and a row for it in the library
// would offer to select, sync or delete it like any folder.
func isTrashDir(d fs.DirEntry) bool { return d.IsDir() && d.Name() == trashDir }

// DownloadFinished is wired as transfer.OnFinished: an upgrade sync moves the
// copy it improved on aside, then the owner is told as usual.
func (s *Server) DownloadFinished(d *transfer.Download) {
	if d.Status == "done" && d.ReplaceOld {
		s.replaceOldCopy(d)
	}
	// a new episode in a watched folder counts from now on
	s.forgetUnwatched()
	// a grab Sonarr/Radarr handed over is theirs to announce; a push or mail
	// from here would only double their own notification
	if !s.isArrJob(d.ID) {
		s.NotifyDownloadFinished(d)
	}
	s.NotifyHaDownload(d)
}

// replaceOldCopy moves the older copy of the episode a finished download
// carries into the trash folder of its directory: every other video there with
// the same episode number (season agreeing or absent), plus their sidecars. A
// file without an episode number is a movie: it replaces the one other video in
// its folder, and leaves a folder with several alone.
func (s *Server) replaceOldCopy(d *transfer.Download) {
	local, err := s.openLocal(filepath.Dir(d.LocalPath))
	if err != nil {
		return
	}
	defer local.Close()
	newBase := filepath.Base(d.LocalPath)
	// the new file was named by the sync's template, so a real episode carries
	// SxxEyy; anything looser (an opening, a preview the template could not
	// number) is not allowed to displace an episode
	se, ep := 0, 0
	if m := epSeasonRe.FindStringSubmatch(newBase); m != nil {
		se, _ = strconv.Atoi(m[1])
		ep, _ = strconv.Atoi(m[2])
	}
	dir, err := local.Root.Open(local.Name)
	if err != nil {
		return
	}
	defer dir.Close()
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return
	}
	var old []string
	episodesAround := false
	for _, e := range entries {
		name := e.Name()
		if !e.Type().IsRegular() || name == newBase || !videoExt[strings.ToLower(filepath.Ext(name))] {
			continue
		}
		if _, n := episodeNumbers(name, ""); n > 0 {
			episodesAround = true
		}
		if ep > 0 && !sameEpisode(name, se, ep) {
			continue
		}
		old = append(old, name)
	}
	// no episode number: a movie only if the folder is not a season folder and
	// holds no episodes - an NCOP or preview file lands beside episodes too,
	// and must not push the one episode there into the trash
	if ep == 0 && (len(old) != 1 || episodesAround || plexSeasonDirRe.MatchString(filepath.Base(local.Name))) {
		return
	}
	for _, name := range old {
		_, _ = s.trashFile(local, name, entries, trashWhy{Reason: "upgrade", By: newBase}) // failures are logged inside
	}
}

// sameEpisode reports whether a file name carries exactly this episode: one
// number, equal to ep, in the same season or in none (files inside a season
// folder often carry no season token). A multi-episode file is never a match -
// it would vanish when its first episode arrives.
func sameEpisode(name string, se, ep int) bool {
	if extraRe.MatchString(name) {
		return false
	}
	p := relname.Read(name)
	if len(p.Episodes) != 1 || len(p.Kinds) > 0 {
		return false
	}
	if n, err := strconv.Atoi(p.Episodes[0]); err != nil || n != ep {
		return false
	}
	return p.Season == 0 || p.Season == se
}

// extraRe spots the files a release ships beside its episodes (creditless
// openings, previews, trailers), whose number is not an episode number.
var extraRe = regexp.MustCompile(`(?i)\bNC(OP|ED)\d*\b|\b(OP|ED|PV)\d+\b|preview|trailer|\bmenu\b|\bextra`)

// trashWhy says why a copy went to the trash: Reason "upgrade" (By names the
// file that replaced it) or "duplicate".
type trashWhy struct {
	Reason string
	By     string
}

// trashFile moves one video and its sidecars (same stem, non-video extension)
// into dir/.weebsync-trash and records them for the sweep, each with the name
// it had, so restore can undo a " (2)" the trash gave it. Returns the absolute
// trash path the video itself now has.
func (s *Server) trashFile(local *transfer.LocalPath, name string, entries []fs.DirEntry, why trashWhy) (string, error) {
	td := filepath.Join(local.Name, trashDir)
	if err := local.Root.MkdirAll(td, 0o755); err != nil {
		slog.Warn("trash folder not created", "dir", logSafe(local.Abs), "err", err)
		return "", err
	}
	// Plex honours this; the walkers here skip the folder by name
	if _, err := local.Root.Stat(filepath.Join(td, ".plexignore")); err != nil {
		local.Root.WriteFile(filepath.Join(td, ".plexignore"), []byte("*\n"), 0o644)
	}
	bare := strings.TrimSuffix(name, filepath.Ext(name))
	var videos []string
	for _, e := range entries {
		if e.Type().IsRegular() && videoExt[strings.ToLower(filepath.Ext(e.Name()))] {
			videos = append(videos, e.Name())
		}
	}
	var group []string
	for _, e := range entries {
		n := e.Name()
		if !e.Type().IsRegular() {
			continue
		}
		if n != name && !sidecarOf(name, n, videos) {
			continue
		}
		group = append(group, n)
	}
	// a copy of the same name already waiting there keeps its place: this one
	// takes a free " (2)" after the stem, its sidecars the same, so they still
	// group with it
	suffix := freeTrashSuffix(local, td, func(sfx string) []string {
		out := make([]string, len(group))
		for i, n := range group {
			out[i] = bare + sfx + n[len(bare):]
		}
		return out
	})
	now := time.Now().Unix()
	moved := ""
	for _, n := range group {
		dst := filepath.Join(td, bare+suffix+n[len(bare):])
		if err := local.Root.Rename(filepath.Join(local.Name, n), dst); err != nil {
			slog.Warn("old copy not moved", "file", logSafe(n), "err", err)
			if n == name {
				return "", err
			}
			continue
		}
		absDst := filepath.Join(local.Root.Name(), dst)
		if n == name {
			moved = absDst
		}
		if _, err := s.DB.Exec(`INSERT OR REPLACE INTO trash_files (path, trashed_at, reason, replaced_by, orig_name) VALUES (?, ?, ?, ?, ?)`,
			absDst, now, why.Reason, why.By, n); err != nil {
			// the copy is already moved; without its row the trash page cannot list it
			slog.Warn("trashed copy not recorded", "file", logSafe(absDst), "err", err)
		}
		slog.Info("old copy moved to trash", "file", logSafe(n), "dir", logSafe(local.Abs))
	}
	if moved == "" {
		return "", fs.ErrNotExist
	}
	return moved, nil
}

// trashPath moves a file (with its sidecars) or a whole folder into the trash
// folder beside it. Used by the duplicates view; the upgrade hook goes through
// trashFile directly. Returns the absolute path the copy has in the trash.
func (s *Server) trashPath(abs string, why trashWhy) (string, error) {
	local, err := s.openLocal(abs)
	if err != nil {
		return "", err
	}
	defer local.Close()
	fi, err := local.Root.Stat(local.Name)
	if err != nil {
		return "", err
	}
	dir, name := filepath.Split(local.Name)
	dir = filepath.Clean(dir)
	if !fi.IsDir() {
		f, err := local.Root.Open(dir)
		if err != nil {
			return "", err
		}
		defer f.Close()
		entries, err := f.ReadDir(-1)
		if err != nil {
			return "", err
		}
		local.Name, local.Abs = dir, filepath.Dir(local.Abs)
		return s.trashFile(local, name, entries, why)
	}
	td := filepath.Join(dir, trashDir)
	if err := local.Root.MkdirAll(td, 0o755); err != nil {
		return "", err
	}
	if _, err := local.Root.Stat(filepath.Join(td, ".plexignore")); err != nil {
		local.Root.WriteFile(filepath.Join(td, ".plexignore"), []byte("*\n"), 0o644)
	}
	// a folder of the same name already waiting there keeps its place
	suffix := freeTrashSuffix(local, td, func(sfx string) []string { return []string{name + sfx} })
	dst := filepath.Join(td, name+suffix)
	if err := local.Root.Rename(local.Name, dst); err != nil {
		return "", err
	}
	absDst := filepath.Join(local.Root.Name(), dst)
	if _, err := s.DB.Exec(`INSERT OR REPLACE INTO trash_files (path, trashed_at, reason, replaced_by, orig_name) VALUES (?, ?, ?, ?, ?)`,
		absDst, time.Now().Unix(), why.Reason, why.By, name); err != nil {
		slog.Warn("trashed folder not recorded", "dir", logSafe(absDst), "err", err)
	}
	slog.Info("folder moved to trash", "dir", logSafe(abs))
	return absDst, nil
}

// freeTrashSuffix picks the suffix that names a trashed copy without
// touching one already in the trash folder td: "" when the plain names are
// free, else " (2)", " (3)" and so on. names maps a suffix to every name the
// copy will take there (a video and its sidecars move as one). A rename
// replaces a file of the same name without a word, and the older copy, still
// promised as restorable, would be gone.
func freeTrashSuffix(local *transfer.LocalPath, td string, names func(suffix string) []string) string {
	taken := func(sfx string) bool {
		for _, n := range names(sfx) {
			// anything but a clean "not there" counts as taken
			if _, err := local.Root.Lstat(filepath.Join(td, n)); !errors.Is(err, fs.ErrNotExist) {
				return true
			}
		}
		return false
	}
	if !taken("") {
		return ""
	}
	for i := 2; i < 1000; i++ {
		if sfx := " (" + strconv.Itoa(i) + ")"; !taken(sfx) {
			return sfx
		}
	}
	// a thousand copies of one name: the time keeps this one apart
	return " (" + strconv.FormatInt(time.Now().UnixNano(), 10) + ")"
}

// origName is the name a trashed copy goes back under: the one recorded when
// it was trashed, else the name it has on disk. A stored name that is not a
// plain base name (a separator, "." or "..") is not trusted, since it ends up
// in a path.
func origName(onDisk, stored string) string {
	if stored == "" || stored == "." || stored == ".." || strings.ContainsAny(stored, "/\\\x00") {
		return onDisk
	}
	return stored
}

// emptyTrash deletes the displaced copies whose grace period is over.
func (s *Server) emptyTrash() {
	rows, err := s.DB.Query(`SELECT path FROM trash_files WHERE trashed_at < ?`, time.Now().Add(-trashTTL).Unix())
	if err != nil {
		return
	}
	defer rows.Close()
	var paths []string
	for rows.Next() {
		var p string
		if rows.Scan(&p) == nil {
			paths = append(paths, p)
		}
	}
	if rows.Err() != nil {
		return // deleting from a partial list is safe but pointless; next run retries
	}
	s.deleteTrash(paths)
}

// trashed reports whether a row's path may be acted on at all: it has to
// resolve under an allowed root, unchanged, and sit directly in a trash
// folder. Whatever a row says, nothing else is ever moved or removed.
func (s *Server) trashed(p string) (*transfer.LocalPath, bool) {
	local, err := s.openLocal(p)
	if err != nil {
		return nil, false
	}
	if local.Abs != p || filepath.Base(filepath.Dir(p)) != trashDir {
		local.Close()
		return nil, false
	}
	return local, true
}

// deleteTrash removes the given rows from disk and the table, and the trash
// folder itself once nothing but the ignore marker is left. A row that is not
// a path inside a trash folder is dropped without touching disk. A row whose
// disk cannot be reached stays: a media disk that is not mounted looks like a
// missing file, and dropping the row would leave the copy in its trash folder
// for good, out of every list. Returns how many went.
func (s *Server) deleteTrash(paths []string) (n int) {
	for _, p := range paths {
		local, err := s.openLocal(p)
		if err != nil {
			// the root cannot be opened (the disk is away) or no longer
			// holds the path: kept for the next delete
			slog.Debug("trash row kept: root not reachable", "file", logSafe(p), "err", err)
			continue
		}
		if local.Abs != p || filepath.Base(filepath.Dir(p)) != trashDir {
			// never acted on: whatever a row says, only a trash entry is removed
			local.Close()
			if _, err := s.DB.Exec(`DELETE FROM trash_files WHERE path = ?`, p); err != nil {
				slog.Warn("bogus trash row not removed", "file", logSafe(p), "err", err)
			}
			continue
		}
		if _, err := local.Root.Lstat(local.Name); err != nil {
			// not there: done with only when the folder the trash sits in is
			// there to say so - an empty mount point lacks that folder too.
			// A trash folder right in the root has no such folder: the root
			// of an empty mount point opens fine, so only the trash folder
			// itself can say the disk is there.
			witness := filepath.Dir(filepath.Dir(local.Name))
			if witness == "." {
				witness = filepath.Dir(local.Name)
			}
			_, perr := local.Root.Stat(witness)
			if !errors.Is(err, fs.ErrNotExist) || perr != nil {
				slog.Debug("trash row kept: copy not reachable", "file", logSafe(p), "err", err)
				local.Close()
				continue
			}
		}
		// a trashed folder goes as a whole; the row names the folder itself
		if err := local.Root.RemoveAll(local.Name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("trash not deleted", "file", logSafe(p), "err", err)
			local.Close()
			continue
		}
		if _, err := s.DB.Exec(`DELETE FROM trash_files WHERE path = ?`, p); err != nil {
			// the file is gone; the row goes with the next delete (not-exist counts as done)
			slog.Warn("trash row not removed", "file", logSafe(p), "err", err)
		}
		slog.Info("trash deleted", "file", logSafe(p))
		n++
		pruneTrashDir(local, filepath.Dir(local.Name))
		local.Close()
	}
	return n
}

// pruneTrashDir removes the trash folder tdRel when only its ignore marker is
// left, so an emptied trash leaves no folder behind.
func pruneTrashDir(local *transfer.LocalPath, tdRel string) {
	dir, err := local.Root.Open(tdRel)
	if err != nil {
		return
	}
	left, readErr := dir.ReadDir(-1)
	dir.Close()
	if readErr == nil && len(left) == 1 && left[0].Name() == ".plexignore" {
		local.Root.Remove(filepath.Join(tdRel, ".plexignore"))
		local.Root.Remove(tdRel)
	}
}
