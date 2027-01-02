package api

import (
	"errors"
	"io/fs"
	"net/http"
	"net/textproto"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/ch4d1/weebsync/internal/auth"
	"github.com/ch4d1/weebsync/internal/db"
	"github.com/ch4d1/weebsync/internal/remote"
	"github.com/ch4d1/weebsync/internal/transfer"
)

var errNotFound = errors.New("not found")

// localRoots is the allowlist of local roots a target may live under: the env
// media mounts (WEEBSYNC_DOWNLOADS) plus the Plex roots configured in settings
// (where the Plex library is locally mounted, as Plex reports the paths). The
// Plex roots let indexPlexLibrary ffprobe the real files and a one-off sync write
// back into the library. Empty falls back to the single download root.
func (s *Server) localRoots() []string {
	roots := append([]string{}, s.LocalRoots...)
	add := func(p string) {
		if p != "" && !slices.Contains(roots, p) {
			roots = append(roots, p)
		}
	}
	if s.DB != nil {
		// user config: extra roots and the local side of any path mapping
		extra, _ := s.plexRootConfig()
		for _, p := range extra {
			add(p)
		}
		// where Sonarr/Radarr keep their media, as configured in arr_roots
		arrExtra, _ := s.arrRootConfig()
		for _, p := range arrExtra {
			add(p)
		}
		// mounts auto-detected from Plex's reported library locations
		for _, p := range splitLines(db.Setting(s.DB, "plex_lib_roots")) {
			add(p)
		}
	}
	if len(roots) == 0 {
		return []string{s.DownloadRoot}
	}
	return roots
}

// plexRootConfig parses the plex_roots setting. Each line is either a bare local
// root, or a "plexPrefix => localPrefix" mapping for when the Plex media is
// mounted locally under a DIFFERENT path than Plex reports (or not under /media
// at all). Returns the extra roots and the prefix mappings.
func (s *Server) plexRootConfig() (roots []string, maps [][2]string) {
	if s.DB == nil {
		return
	}
	return parsePlexRoots(db.Setting(s.DB, "plex_roots"))
}

// parsePlexRoots splits the plex_roots setting into bare local roots and
// "plexPrefix => localPrefix" prefix mappings (trailing slashes trimmed).
func parsePlexRoots(setting string) (roots []string, maps [][2]string) {
	for _, ln := range splitLines(setting) {
		if i := strings.Index(ln, "=>"); i >= 0 {
			from := strings.TrimRight(strings.TrimSpace(ln[:i]), "/")
			to := strings.TrimRight(strings.TrimSpace(ln[i+2:]), "/")
			if from != "" && to != "" {
				maps = append(maps, [2]string{from, to})
				roots = append(roots, to)
			}
			continue
		}
		roots = append(roots, filepath.Clean(ln))
	}
	return
}

// mapPlexPath rewrites a Plex-reported file path to where it is mounted locally,
// per the configured prefix mappings; unchanged when no mapping applies (the
// common shared-mount case).
func (s *Server) mapPlexPath(p string) string {
	_, maps := s.plexRootConfig()
	return applyPathMap(p, maps)
}

// applyPathMap swaps the longest matching plexPrefix in p for its localPrefix.
func applyPathMap(p string, maps [][2]string) string {
	best := -1
	var from, to string
	for _, m := range maps {
		if (p == m[0] || strings.HasPrefix(p, m[0]+"/")) && len(m[0]) > best {
			best, from, to = len(m[0]), m[0], m[1]
		}
	}
	if best < 0 {
		return p
	}
	return to + strings.TrimPrefix(p, from)
}

// LocalRootsWithPlex is the exported view of localRoots for wiring at startup
// (the transfer manager's allowlist must include the configured Plex roots).
func (s *Server) LocalRootsWithPlex() []string { return s.localRoots() }

// splitLines returns the non-empty, trimmed lines of s.
func splitLines(s string) []string {
	var out []string
	for _, ln := range strings.Split(s, "\n") {
		if ln = strings.TrimSpace(ln); ln != "" {
			out = append(out, ln)
		}
	}
	return out
}

// normalizeRoots cleans a newline-separated root list to absolute, deduplicated
// lines for storage (trailing slashes stripped, blanks dropped).
func normalizeRoots(s string) string {
	var out []string
	for _, p := range splitLines(s) {
		p = filepath.Clean(p)
		if !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	return strings.Join(out, "\n")
}

// virtualEntries lists one navigation level ABOVE the real roots. ok=false
// when rel is a root or inside one (real filesystem browsing applies). Roots
// below rel are grouped by their next path component and each group is
// compressed to the longest chain its members share (capped at a root), so
// sibling mounts collapse instead of listing every allowlist line. A level
// with a single virtual entry is skipped (descend directly).
func virtualEntries(roots []string, rel string) ([]remote.Entry, bool) {
	base := path.Clean("/" + strings.TrimPrefix(rel, "/"))
	if base == "/" {
		base = ""
	}
	var under []string
	for _, r := range roots {
		r = filepath.Clean(r)
		if r == base || strings.HasPrefix(base, r+"/") {
			return nil, false // rel is a root or inside one: real browsing
		}
		if strings.HasPrefix(r, base+"/") {
			under = append(under, r)
		}
	}
	if len(under) == 0 {
		return nil, false
	}
	groups := map[string][]string{}
	for _, r := range under {
		first := strings.SplitN(strings.TrimPrefix(r, base+"/"), "/", 2)[0]
		groups[first] = append(groups[first], r)
	}
	entries := make([]remote.Entry, 0, len(groups))
	for first, members := range groups {
		chain := commonRootChain(base+"/"+first, members)
		entries = append(entries, remote.Entry{
			Name:  strings.TrimPrefix(chain, base+"/"),
			Path:  chain,
			IsDir: true,
		})
	}
	slices.SortFunc(entries, func(a, b remote.Entry) int { return strings.Compare(a.Name, b.Name) })
	// a level with exactly one non-root entry adds a pointless click: descend
	if len(entries) == 1 && !slices.Contains(under, entries[0].Path) {
		if deeper, ok := virtualEntries(roots, entries[0].Path); ok {
			return deeper, true
		}
	}
	return entries, true
}

// commonRootChain extends chain component-wise while every member still lies
// on it, stopping when the chain IS one of the members (a real root must stay
// a browseable entry, never be skipped over).
func commonRootChain(chain string, members []string) string {
	for {
		if slices.Contains(members, chain) {
			return chain
		}
		next := ""
		for _, m := range members {
			rest := strings.TrimPrefix(m, chain+"/")
			comp := strings.SplitN(rest, "/", 2)[0]
			if next == "" {
				next = comp
			} else if next != comp {
				return chain // members diverge here
			}
		}
		chain = chain + "/" + next
	}
}

// safeLocal resolves a target path to an absolute path under one of the allowed
// roots (or, for a legacy/relative path, under the primary root).
func (s *Server) safeLocal(rel string) (string, error) {
	return transfer.ResolveLocal(s.localRoots(), rel)
}

func (s *Server) openLocal(rel string) (*transfer.LocalPath, error) {
	return transfer.OpenLocal(s.localRoots(), rel)
}

// localExists reports whether the file p exists inside the allowed roots; a
// link that leads outside does not count. It answers from the folder cache:
// the hourly Plex index asks this for every season, and a stat per season on
// a cold inode cache is enough to wake a sleeping disk every hour.
func (s *Server) localExists(p string) bool {
	name := filepath.Base(p)
	for _, f := range s.localFiles(filepath.Dir(p)) {
		if f.sub == name {
			return true
		}
	}
	return false
}

// @Summary  Browse local directory
// @Description Lists entries in a directory under the download root.
// @Tags     Browse
// @Produce  json
// @Param    path query string false "Path relative to the download root"
// @Success  200 {array} remote.Entry
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/browse/local [get]
func (s *Server) handleBrowseLocal(w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	roots := s.localRoots()
	// virtual levels above the real roots: with several allowed mounts the
	// top level (and any shared parent) shows a COMPRESSED tree instead of one
	// entry per mount - a dozen roots under /media/<disk>/plex collapse into
	// one entry per disk
	if len(roots) > 1 {
		if entries, ok := virtualEntries(roots, rel); ok {
			writeJSON(w, http.StatusOK, entries)
			return
		}
	}
	local, err := s.openLocal(rel)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	defer local.Close()
	dir, err := local.Root.Open(local.Name)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cannot read directory")
		return
	}
	defer dir.Close()
	items, err := dir.ReadDir(-1)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cannot read directory")
		return
	}
	entries := make([]remote.Entry, 0, len(items))
	for _, it := range items {
		if isTrashDir(it) {
			continue
		}
		info, err := it.Info()
		var size int64
		var mod time.Time
		if err == nil {
			size, mod = info.Size(), info.ModTime()
		}
		// single root: keep paths root-relative (legacy, breadcrumbs stay inside
		// the root). Multi-root: absolute container paths so a chosen mount is
		// unambiguous.
		p := path.Join("/", rel, it.Name())
		if len(roots) > 1 {
			p = path.Join(local.Abs, it.Name())
		}
		entries = append(entries, remote.Entry{
			Name:    it.Name(),
			Path:    p,
			Size:    size,
			IsDir:   it.IsDir(),
			ModTime: mod,
		})
	}
	writeJSON(w, http.StatusOK, entries)
}

// MkdirLocalRequest is the body of handleMkdirLocal.
type MkdirLocalRequest struct {
	Path string `json:"path"`
}

// @Summary  Create local directory
// @Description Creates a directory (and parents) under the download root.
// @Tags     Browse
// @Accept   json
// @Produce  json
// @Param    body body MkdirLocalRequest true "Directory path relative to the download root"
// @Success  201 {object} OkResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/browse/local/mkdir [post]
func (s *Server) handleMkdirLocal(w http.ResponseWriter, r *http.Request) {
	var in MkdirLocalRequest
	if !readJSON(w, r, &in) {
		return
	}
	local, err := s.openLocal(in.Path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	defer local.Close()
	if err := local.Root.MkdirAll(local.Name, 0o755); err != nil {
		writeErr(w, http.StatusInternalServerError, "mkdir failed")
		return
	}
	writeJSON(w, http.StatusCreated, OkResponse{Status: "ok"})
}

// localServerID is the pseudo server id of the local filesystem. Real servers
// start at 1, so 0 lets the catalog (scopes, matches, rematch jobs) treat the
// download roots like just another source without a second set of tables.
const localServerID int64 = 0

// listLocal lists the directories of a local path for the catalog, using the
// same root confinement as the plain local browser.
func (s *Server) listLocal(rel string) ([]remote.Entry, error) {
	roots := s.localRoots()
	// virtual root: several mounts are listed as their own entries, mirroring
	// handleBrowseLocal. The catalog passes "/" for the root, the picker ""
	if (rel == "" || rel == "/") && len(roots) > 1 {
		out := make([]remote.Entry, 0, len(roots))
		for _, root := range roots {
			root = filepath.Clean(root)
			out = append(out, remote.Entry{Name: strings.TrimPrefix(root, "/"), Path: root, IsDir: true})
		}
		return out, nil
	}
	local, err := s.openLocal(rel)
	if err != nil {
		return nil, err
	}
	defer local.Close()
	dir, err := local.Root.Open(local.Name)
	if err != nil {
		return nil, errors.New("cannot read directory")
	}
	defer dir.Close()
	items, err := dir.ReadDir(-1)
	if err != nil {
		return nil, errors.New("cannot read directory")
	}
	out := make([]remote.Entry, 0, len(items))
	for _, it := range items {
		if isTrashDir(it) {
			continue
		}
		p := path.Join("/", rel, it.Name())
		if len(roots) > 1 {
			p = path.Join(local.Abs, it.Name())
		}
		out = append(out, remote.Entry{Name: it.Name(), Path: p, IsDir: it.IsDir()})
	}
	return out, nil
}

// LocalStat is what a local catalog folder holds on disk. The local catalog
// answers "what do I have and is it complete", so the card carries the file
// counts and the size instead of a sync button.
type LocalStat struct {
	Videos  int    `json:"videos"`  // video files, at any depth
	Files   int    `json:"files"`   // all files, at any depth
	Bytes   int64  `json:"bytes"`   // total size
	ModTime string `json:"modTime"` // newest file, RFC3339, "" when empty
	// video files whose name says which episode they are, so a show that
	// has one episode so far is not taken for a film (kindFromStat)
	episodes int
}

type statEntry struct {
	stat LocalStat
	at   time.Time
}

// statTTL keeps a folder's walk result around while the user pages through the
// catalog; a poll every few seconds must not re-walk a media library.
const statTTL = 60 * time.Second

// statWalkLimit bounds a single folder walk. A season folder has dozens of
// files, so anything past this is a mount someone pointed at by accident -
// counting it fully would stall the request.
const statWalkLimit = 20000

// localStat sums up a folder's contents, cached for statTTL.
func (s *Server) localStat(abs string) LocalStat {
	s.statMu.Lock()
	if e, ok := s.statCache[abs]; ok && time.Since(e.at) < statTTL {
		s.statMu.Unlock()
		return e.stat
	}
	s.statMu.Unlock()

	var st LocalStat
	var newest time.Time
	seen := 0
	local, err := s.openLocal(abs)
	if err == nil {
		defer local.Close()
		fs.WalkDir(local.Root.FS(), filepath.ToSlash(local.Name), func(_ string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil // unreadable entry: skip, a partial count still helps
			}
			if d.IsDir() {
				return skipTrash(d) // copies waiting for deletion are not what the folder holds
			}
			if seen++; seen > statWalkLimit {
				return fs.SkipAll
			}
			st.Files++
			if transfer.VideoExt[strings.ToLower(path.Ext(d.Name()))] {
				st.Videos++
				if isEpisodeFile(d.Name()) {
					st.episodes++
				}
			}
			if info, ierr := d.Info(); ierr == nil {
				st.Bytes += info.Size()
				if info.ModTime().After(newest) {
					newest = info.ModTime()
				}
			}
			return nil
		})
	}
	if !newest.IsZero() {
		st.ModTime = newest.Format(time.RFC3339)
	}

	s.statMu.Lock()
	if s.statCache == nil {
		s.statCache = map[string]statEntry{}
	}
	s.statCache[abs] = statEntry{st, time.Now()}
	s.statMu.Unlock()
	return st
}

// isLocalRoot reports whether abs is one of the allowed roots itself. Renaming
// or deleting a root would wipe (or move out of) a whole media mount, and
// ResolveLocal happily maps ".." back onto the root, so both writers check it.
func (s *Server) isLocalRoot(abs string) bool {
	for _, root := range s.localRoots() {
		if abs == filepath.Clean(root) {
			return true
		}
	}
	return false
}

// RenameLocalRequest is the body of handleRenameLocal.
type RenameLocalRequest struct {
	Path string `json:"path"` // entry to rename, under an allowed root
	Name string `json:"name"` // new base name, no path separators
}

// @Summary  Rename local entry
// @Description Renames a file or directory under the download root. Admin only.
// @Tags     Browse
// @Accept   json
// @Produce  json
// @Param    body body RenameLocalRequest true "Entry path and new name"
// @Success  200 {object} OkResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  403 {object} ErrorResponse
// @Failure  409 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/browse/local/rename [post]
func (s *Server) handleRenameLocal(w http.ResponseWriter, r *http.Request) {
	var in RenameLocalRequest
	if !readJSON(w, r, &in) {
		return
	}
	name := strings.TrimSpace(in.Name)
	// a plain base name only: anything with a separator (or a dot entry) could
	// move the file out of its folder, even though safeLocal would still keep
	// it inside a root
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) {
		writeErr(w, http.StatusBadRequest, "invalid name")
		return
	}
	local, err := s.openLocal(in.Path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	defer local.Close()
	if local.Name == "." {
		writeErr(w, http.StatusBadRequest, "cannot rename a root")
		return
	}
	// abs is already inside a root, so staying in the same directory keeps the
	// result inside that root too - resolving the target through safeLocal again
	// would re-anchor it at the root. Base() plus the containment check below is
	// redundant with the name check above, but it is the shape static analysis
	// recognises as a path-traversal barrier.
	dir := filepath.Dir(local.Name)
	dst := filepath.Join(dir, filepath.Base(name))
	if _, err := local.Root.Lstat(dst); err == nil {
		writeErr(w, http.StatusConflict, "target exists")
		return
	}
	if err := local.Root.Rename(local.Name, dst); err != nil {
		writeErr(w, http.StatusInternalServerError, "rename failed")
		return
	}
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// DeleteLocalRequest is the body of handleDeleteLocal.
type DeleteLocalRequest struct {
	Path      string `json:"path"`
	Recursive bool   `json:"recursive"` // required to delete a non-empty directory
}

// @Summary  Delete local entry
// @Description Deletes a file or directory under the download root. A non-empty directory needs recursive=true. Admin only.
// @Tags     Browse
// @Accept   json
// @Produce  json
// @Param    body body DeleteLocalRequest true "Entry path and recursive flag"
// @Success  200 {object} OkResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  403 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/browse/local [delete]
func (s *Server) handleDeleteLocal(w http.ResponseWriter, r *http.Request) {
	var in DeleteLocalRequest
	if !readJSON(w, r, &in) {
		return
	}
	local, err := s.openLocal(in.Path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	defer local.Close()
	if local.Name == "." {
		writeErr(w, http.StatusBadRequest, "cannot delete a root")
		return
	}
	if in.Recursive {
		err = local.Root.RemoveAll(local.Name)
	} else {
		// plain Remove fails on a non-empty directory, which is the point:
		// wiping a folder full of episodes has to be asked for explicitly
		err = local.Root.Remove(local.Name)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "delete failed")
		return
	}
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// browseMissing reports whether a remote listing failed because the folder
// is not there, for the browse page's 404. It reads FTP more loosely than the
// crawler's gone(): every 550 counts, since servers word a missing folder in
// many ways ("Failed to open directory.", "The system cannot find the path
// specified."). A wrong guess here only words an error, while gone() deletes
// an indexed subtree and so stays strict.
func browseMissing(err error) bool {
	if gone(err) {
		return true
	}
	var ftpErr *textproto.Error
	return errors.As(err, &ftpErr) && ftpErr.Code == 550
}

// @Summary  Browse remote directory
// @Description Lists entries in a directory on the given remote server. Defaults to the server root when no path is given.
// @Tags     Browse
// @Produce  json
// @Param    id   path  int    true  "Server ID"
// @Param    path query string false "Remote directory path"
// @Success  200 {array} remote.Entry
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  409 {object} HostKeyConflict "SSH host key or FTPS certificate not trusted"
// @Failure  502 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/servers/{id}/browse [get]
func (s *Server) handleBrowseRemote(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	id := pathID(r)
	client, rootPath, err := s.DialServer(u.ID, id)
	if err != nil {
		writeDialErr(w, err)
		return
	}
	defer client.Close()
	dir := r.URL.Query().Get("path")
	if dir == "" {
		dir = rootPath
	}
	entries, err := client.List(dir)
	if err != nil {
		// a folder that is not there is the caller's miss, not a server fault:
		// a 404 lets the page say "not found" instead of "server error"
		status := http.StatusBadGateway
		if browseMissing(err) {
			status = http.StatusNotFound
		}
		writeErr(w, status, err.Error())
		return
	}
	s.spawn(func() { s.indexDir(id, dir, entries) }) // free index feed, no extra remote requests
	writeJSON(w, http.StatusOK, entries)
}
