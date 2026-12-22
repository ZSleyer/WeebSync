package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ch4d1/weebsync/internal/db"
	"github.com/ch4d1/weebsync/internal/logbus"
	"github.com/ch4d1/weebsync/internal/secret"
)

// Admin job/cache introspection and triggers: one status endpoint for the
// background machinery (match queue, crawler, watches) plus manual job runs.
// All routes are admin-only and cross-user by design - caches and the remote
// index are shared infrastructure. What lives where is described once, in
// datastores.go; this file only reads and triggers.

// ttlSetting reads an hours setting, falling back to def when unset/zero.
func (s *Server) ttlSetting(key string, def time.Duration) time.Duration {
	if h, _ := strconv.Atoi(db.Setting(s.DB, key)); h > 0 {
		return time.Duration(h) * time.Hour
	}
	return def
}

// scopeTTL is a cache store's effective TTL with the admin override applied.
func (s *Server) scopeTTL(st dataStore) time.Duration {
	if st.setting == "" {
		return st.ttl
	}
	return s.ttlSetting(st.setting, st.ttl)
}

// escapeLike escapes LIKE wildcards so user input matches literally
// (queries using it must carry ESCAPE '\').
func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// pageParams reads offset/limit query parameters (limit default 50, cap 200).
func pageParams(r *http.Request) (offset, limit int) {
	offset, _ = strconv.Atoi(r.URL.Query().Get("offset"))
	if offset < 0 {
		offset = 0
	}
	limit, _ = strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	return
}

// jobsSnapshot returns the currently running background jobs: the queued
// per-folder match jobs ("m:...") collapsed into a count, everything else
// by key (capped, sorted for stable output).
func (s *Server) jobsSnapshot() (keys []string, matchQueue int) {
	s.matchMu.Lock()
	defer s.matchMu.Unlock()
	for k := range s.matchJobs {
		if strings.HasPrefix(k, "m:") {
			matchQueue++
		} else {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	if len(keys) > 20 {
		keys = keys[:20]
	}
	return
}

type adminIndexServer struct {
	ID              int64  `json:"id"`
	Name            string `json:"name"`
	Rows            int    `json:"rows"`
	Dirs            int    `json:"dirs"`
	PendingDirs     int    `json:"pendingDirs"` // known but never listed
	StalestListedAt string `json:"stalestListedAt"`
	IntervalMin     int    `json:"intervalMin"` // effective crawl interval
	Batch           int    `json:"batch"`       // effective listings per crawl
}

type adminMatchStat struct {
	ServerID  int64  `json:"serverId"`
	Name      string `json:"name"`
	Source    string `json:"source"`
	Total     int    `json:"total"`
	Matched   int    `json:"matched"`
	Unmatched int    `json:"unmatched"` // automatic "no match" rows
	Manual    int    `json:"manual"`
}

type adminJobsResponse struct {
	Running    []string         `json:"running"`
	MatchQueue int              `json:"matchQueue"`
	TTL        adminTTLInfo     `json:"ttl"`
	Plex       adminPlexInfo    `json:"plex"`
	Anilist    adminAnilistInfo `json:"anilist"`
	Index      adminIndexInfo   `json:"index"`
	Watch      adminWatchInfo   `json:"watch"`
	Matches    []adminMatchStat `json:"matches"`
	// LogLevel is the current effective log level (trace|debug|info|warn|error).
	LogLevel string `json:"logLevel"`
}

// adminTTLInfo reports the effective cache TTLs in hours.
type adminTTLInfo struct {
	AnilistH int `json:"anilistH"`
	TmdbH    int `json:"tmdbH"`
	PlexH    int `json:"plexH"`
}

// adminTTLRequest is a partial TTL update: a key left out keeps its value.
type adminTTLRequest struct {
	AnilistH *int `json:"anilistH,omitempty"`
	TmdbH    *int `json:"tmdbH,omitempty"`
	PlexH    *int `json:"plexH,omitempty"`
}

type adminPlexInfo struct {
	Configured    bool   `json:"configured"`
	SuggestionsAt string `json:"suggestionsAt"`
	TTLSec        int    `json:"ttlSec"`
}

type adminAnilistInfo struct {
	Accounts int `json:"accounts"`
}

type adminIndexInfo struct {
	TickSec    int                `json:"tickSec"`
	RecheckSec int                `json:"recheckSec"`
	Servers    []adminIndexServer `json:"servers"`
}

type adminWatchInfo struct {
	IntervalMin int `json:"intervalMin"`
	Count       int `json:"count"`
}

// handleAdminJobs reports the state of all background machinery.
//
// @Summary      Background jobs status
// @Description  Reports the state of all background machinery: running jobs, match queue, effective TTLs, Plex/AniList/index/watch info and per-server match stats (admin only). Cache and data store sizes live in /api/admin/data.
// @Tags         Admin
// @Produce      json
// @Success      200  {object}  adminJobsResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/jobs [get]
func (s *Server) handleAdminJobs(w http.ResponseWriter, r *http.Request) {
	out := adminJobsResponse{
		Running: []string{},
		Index: adminIndexInfo{
			TickSec:    int(crawlTick / time.Second),
			RecheckSec: int(crawlRecheck / time.Second),
			Servers:    []adminIndexServer{},
		},
		Matches: []adminMatchStat{},
	}
	running, matchQueue := s.jobsSnapshot()
	out.Running = append(out.Running, running...)
	out.MatchQueue = matchQueue

	out.TTL = adminTTLInfo{
		AnilistH: int(s.ttlSetting("ttl_anilist_h", 24*time.Hour) / time.Hour),
		TmdbH:    int(s.ttlSetting("ttl_tmdb_h", 24*time.Hour) / time.Hour),
		PlexH:    int(s.plexSuggestTTL() / time.Hour),
	}

	out.Plex = adminPlexInfo{Configured: s.plexClient() != nil, TTLSec: int(s.plexSuggestTTL() / time.Second)}
	// the overview's counters: a failed read shows the zero value
	_ = s.DB.QueryRow(`SELECT fetched_at FROM anilist_cache WHERE key = 'plex:suggestions:v3'`).Scan(&out.Plex.SuggestionsAt)

	_ = s.DB.QueryRow(`SELECT COUNT(*) FROM anilist_accounts`).Scan(&out.Anilist.Accounts)

	rows, err := s.DB.Query(`SELECT s.id, s.name, COUNT(i.path), COALESCE(SUM(i.is_dir),0),
		COALESCE(SUM(i.is_dir = 1 AND i.listed_at = ''),0),
		COALESCE(MIN(CASE WHEN i.is_dir = 1 AND i.listed_at != '' THEN i.listed_at END),'')
		FROM servers s LEFT JOIN remote_index i ON i.server_id = s.id
		GROUP BY s.id ORDER BY s.id`)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var v adminIndexServer
		if err := rows.Scan(&v.ID, &v.Name, &v.Rows, &v.Dirs, &v.PendingDirs, &v.StalestListedAt); err != nil {
			dbErr(w, err)
			return
		}
		out.Index.Servers = append(out.Index.Servers, v)
	}
	if rows.Err() != nil {
		dbErr(w, rows.Err())
		return
	}
	for i := range out.Index.Servers {
		v := &out.Index.Servers[i]
		v.IntervalMin = int(s.crawlIntervalFor(v.ID) / time.Minute)
		v.Batch = s.crawlBatchFor(v.ID)
	}

	out.Watch.IntervalMin = s.watchInterval()
	_ = s.DB.QueryRow(`SELECT COUNT(*) FROM watches`).Scan(&out.Watch.Count)

	rows, err = s.DB.Query(`SELECT m.server_id, s.name, m.source, COUNT(*),
		SUM(m.media_id != 0), SUM(m.media_id = 0 AND m.manual = 0), SUM(m.manual)
		FROM catalog_matches m JOIN servers s ON s.id = m.server_id
		GROUP BY m.server_id, m.source ORDER BY m.server_id, m.source`)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var v adminMatchStat
		if err := rows.Scan(&v.ServerID, &v.Name, &v.Source, &v.Total, &v.Matched, &v.Unmatched, &v.Manual); err != nil {
			dbErr(w, err)
			return
		}
		out.Matches = append(out.Matches, v)
	}
	if rows.Err() != nil {
		dbErr(w, rows.Err())
		return
	}

	if s.Logs != nil {
		out.LogLevel = logbus.LevelString(s.Logs.Level.Level())
	}

	writeJSON(w, http.StatusOK, out)
}

// jobStartedResponse acknowledges a fire-and-forget background job.
type jobStartedResponse struct {
	Status string `json:"status" example:"started"`
}

// jobQueuedResponse reports how many folders a rematch job re-queued.
type jobQueuedResponse struct {
	Queued int `json:"queued"`
}

// handleAdminJobRun triggers one background job by name.
// POST /api/admin/jobs/{name}/run {serverId?, all?}
//
// @Summary      Run background job
// @Description  Triggers one background job by name (admin only): plex-suggestions, anilist-suggestions, index-crawl, geoip or rematch. Crawl/rematch require serverId; rematch returns a queued count, the others a started status.
// @Tags         Admin
// @Accept       json
// @Produce      json
// @Param        name     path      string  true  "job name"
// @Param        request  body      object  false  "serverId and all flag"
// @Success      200  {object}  jobStartedResponse
// @Failure      400  {object}  ErrorResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      404  {object}  ErrorResponse
// @Failure      409  {object}  ErrorResponse
// @Failure      415  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/jobs/{name}/run [post]
func (s *Server) handleAdminJobRun(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ServerID int64 `json:"serverId"`
		All      bool  `json:"all"`
	}
	if r.ContentLength > 0 && !readJSON(w, r, &in) {
		return
	}
	switch r.PathValue("name") {
	case "plex-suggestions":
		s.runJob("plex:suggest", func(ctx context.Context) { s.buildPlexSuggestions(ctx) })
		writeJSON(w, http.StatusOK, jobStartedResponse{Status: "started"})

	case "anilist-suggestions":
		// force-refresh every linked account's watchlist cache
		rows, err := s.DB.Query(`SELECT anilist_user_id, token_enc FROM anilist_accounts`)
		if err != nil {
			dbErr(w, err)
			return
		}
		type account struct {
			alID  int
			token string
		}
		var accounts []account
		defer rows.Close()
		for rows.Next() {
			var alID int
			var enc []byte
			if rows.Scan(&alID, &enc) != nil {
				continue
			}
			token, err := secret.Decrypt(enc)
			if err != nil {
				continue
			}
			accounts = append(accounts, account{alID, token})
		}
		if rows.Err() != nil {
			dbErr(w, rows.Err())
			return
		}
		for _, a := range accounts {
			s.Anilist.InvalidateUserList(a.alID)
			s.buildAnilistSuggestions(a.alID, a.token)
		}
		writeJSON(w, http.StatusOK, jobStartedResponse{Status: "started"})

	case "index-crawl":
		if in.ServerID == 0 {
			writeErr(w, http.StatusBadRequest, "serverId required")
			return
		}
		var userID int64
		var root string
		if err := s.DB.QueryRow(`SELECT user_id, root_path FROM servers WHERE id = ?`, in.ServerID).
			Scan(&userID, &root); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				writeErr(w, http.StatusNotFound, "server not found")
				return
			}
			dbErr(w, err)
			return
		}
		// one batch with the server's configured budget; the manual trigger
		// ignores the crawl interval by design
		s.runJob(fmt.Sprintf("crawl:%d", in.ServerID), func(ctx context.Context) {
			s.crawlServer(ctx, userID, in.ServerID, root, s.crawlBatchFor(in.ServerID))
		})
		writeJSON(w, http.StatusOK, jobStartedResponse{Status: "started"})

	case "geoip":
		if !s.geoipEnabled() {
			writeErr(w, http.StatusConflict, "geolocation is off")
			return
		}
		s.runJobFor(geoipJob, geoipTimeout+time.Minute, func(ctx context.Context) { s.updateGeoip(ctx, true) })
		writeJSON(w, http.StatusOK, jobStartedResponse{Status: "started"})

	case "rematch":
		if in.ServerID == 0 {
			writeErr(w, http.StatusBadRequest, "serverId required")
			return
		}
		n, err := s.rematchServer(in.ServerID, in.All)
		if err != nil {
			dbErrDetail(w, "rematch", err)
			return
		}
		writeJSON(w, http.StatusOK, jobQueuedResponse{Queued: n})

	case "rematch-all":
		n, err := s.rematchAll(in.All)
		if err != nil {
			dbErrDetail(w, "rematch", err)
			return
		}
		writeJSON(w, http.StatusOK, jobQueuedResponse{Queued: n})

	default:
		writeErr(w, http.StatusNotFound, "unknown job")
	}
}

// rematchAll is the sledgehammer: re-queue automatic matches on every server
// plus the local filesystem (id 0). Used to force old matches onto the new
// series structure when the self-healing sweep is too slow, and by the data
// reset to refill what it just emptied. Returns the total queued; a failing
// server stops the run with the error (what was queued so far stays queued).
func (s *Server) rematchAll(all bool) (int, error) {
	// a failed read leaves only the local filesystem to re-queue
	ids, err := s.serverIDs()
	if err != nil {
		slog.Warn("rematch: reading servers failed", "err", err)
	}
	ids = append(ids, localServerID)
	total := 0
	for _, id := range ids {
		n, err := s.rematchServer(id, all)
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

// rematchServer re-queues a server's automatic matches with a forced (cache-
// bypassing) search - by default only "no match" rows, with all=true every
// automatic match. Manual rows (manual=1) are left alone. Returns the count.
// Dropping the row makes the catalog show these as pending while the forced
// search runs, same as handleCatalogRematch. The rows go in one transaction
// BEFORE the searches are queued, so a result the worker writes quickly can
// never be deleted again; a read or delete failure queues nothing.
func (s *Server) rematchServer(serverID int64, all bool) (int, error) {
	cond := "AND media_id = 0"
	if all {
		cond = ""
	}
	// deletes only the rows it read, so a short list does no harm
	matches, err := s.automaticMatches(`server_id = ? AND manual = 0 `+cond, serverID)
	if err != nil {
		return 0, err
	}
	err = db.Tx(s.DB, func(tx *sql.Tx) error {
		for _, m := range matches {
			if _, err := tx.Exec(`DELETE FROM catalog_matches WHERE server_id = ? AND folder = ? AND manual = 0`,
				m.serverID, m.folder); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	s.queueMatches(matches)
	return len(matches), nil
}

// catalogMatch is one folder waiting to be searched again.
type catalogMatch struct {
	serverID int64
	folder   string
	source   string
}

// automaticMatches reads the match rows selected by cond (which must never
// include manual rows - those are nobody's to re-run).
func (s *Server) automaticMatches(cond string, args ...any) ([]catalogMatch, error) {
	rows, err := s.DB.Query(`SELECT server_id, folder, source FROM catalog_matches WHERE `+cond, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []catalogMatch
	for rows.Next() {
		var m catalogMatch
		if err := rows.Scan(&m.serverID, &m.folder, &m.source); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// queueMatches fires one forced (cache-bypassing) search per folder, routed to
// the client that owns the row's metadata source.
func (s *Server) queueMatches(matches []catalogMatch) {
	for _, m := range matches {
		switch m.source {
		case "tmdb:tv", "tmdb:movie":
			s.queueTmdbMatch(m.serverID, m.folder, path.Base(m.folder), strings.TrimPrefix(m.source, "tmdb:"), true)
		case "tvdb":
			s.queueTvdbMatch(m.serverID, m.folder, path.Base(m.folder), true)
		case tvdbMovieSource:
			s.queueTvdbMovieMatch(m.serverID, m.folder, path.Base(m.folder))
		default: // anilist, anilist:manga
			s.queueMatch(m.serverID, m.folder, path.Base(m.folder), true, m.source == mangaSource)
		}
	}
}

// deletedResponse reports how many rows a delete affected.
type deletedResponse struct {
	Deleted int64 `json:"deleted"`
}

type adminCacheEntry struct {
	Key       string `json:"key"`
	FetchedAt string `json:"fetchedAt"`
	Stale     bool   `json:"stale"`
	Bytes     int    `json:"bytes"`
}

// adminCacheEntriesResponse is one page of cache rows plus the total count.
type adminCacheEntriesResponse struct {
	Total   int               `json:"total"`
	Entries []adminCacheEntry `json:"entries"`
}

// handleAdminCacheEntries pages through the cache rows of one scope.
// GET /api/admin/cache/{scope}/entries?q=&offset=&limit=
//
// @Summary      List cache entries
// @Description  Pages through the cache rows of one scope, optionally filtered by key substring (admin only).
// @Tags         Admin
// @Produce      json
// @Param        scope   path      string  true   "cache scope"
// @Param        q       query     string  false  "key substring filter"
// @Param        offset  query     int     false  "row offset"
// @Param        limit   query     int     false  "page size (default 50, max 200)"
// @Success      200  {object}  adminCacheEntriesResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      404  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/cache/{scope}/entries [get]
func (s *Server) handleAdminCacheEntries(w http.ResponseWriter, r *http.Request) {
	st, ok := cacheStoreFor(r.PathValue("scope"))
	if !ok {
		writeErr(w, http.StatusNotFound, "unknown scope")
		return
	}
	offset, limit := pageParams(r)
	// the store owns its row condition, so a multi-prefix scope and the
	// catch-all (defined by exclusion) page exactly what they report
	where, args := st.filter()
	if q := r.URL.Query().Get("q"); q != "" {
		where += ` AND key LIKE '%' || ? || '%' ESCAPE '\'`
		args = append(args, escapeLike(q))
	}
	total := 0
	if err := s.DB.QueryRow(`SELECT COUNT(*) FROM anilist_cache WHERE `+where, args...).Scan(&total); err != nil {
		dbErr(w, err)
		return
	}
	rows, err := s.DB.Query(`SELECT key, fetched_at, LENGTH(payload),
		COALESCE(datetime(fetched_at) <= datetime('now', ?), 0)
		FROM anilist_cache WHERE `+where+` ORDER BY fetched_at DESC LIMIT ? OFFSET ?`,
		append([]any{fmt.Sprintf("-%d seconds", int(s.scopeTTL(st)/time.Second))}, append(args, limit, offset)...)...)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	entries := []adminCacheEntry{}
	for rows.Next() {
		var e adminCacheEntry
		if err := rows.Scan(&e.Key, &e.FetchedAt, &e.Bytes, &e.Stale); err != nil {
			dbErr(w, err)
			return
		}
		entries = append(entries, e)
	}
	if rows.Err() != nil {
		dbErr(w, rows.Err())
		return
	}
	writeJSON(w, http.StatusOK, adminCacheEntriesResponse{Total: total, Entries: entries})
}

// handleAdminCacheEntryDelete deletes exactly one cache row. The key must
// belong to the scope so a scoped delete cannot remove foreign keys - for the
// catch-all scope that means it must match no other scope's prefix.
// DELETE /api/admin/cache/{scope}/entries?key=<full key>
//
// @Summary      Delete cache entry
// @Description  Deletes exactly one cache row (admin only). The key must belong to the scope; for the catch-all scope that means no other scope claims it.
// @Tags         Admin
// @Produce      json
// @Param        scope  path      string  true  "cache scope"
// @Param        key    query     string  true  "full cache key (must belong to the scope)"
// @Success      200  {object}  deletedResponse
// @Failure      400  {object}  ErrorResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      404  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/cache/{scope}/entries [delete]
func (s *Server) handleAdminCacheEntryDelete(w http.ResponseWriter, r *http.Request) {
	st, ok := cacheStoreFor(r.PathValue("scope"))
	if !ok {
		writeErr(w, http.StatusNotFound, "unknown scope")
		return
	}
	key := r.URL.Query().Get("key")
	if key == "" || !st.ownsKey(key) {
		writeErr(w, http.StatusBadRequest, "key does not belong to this scope")
		return
	}
	res, err := s.DB.Exec(`DELETE FROM anilist_cache WHERE key = ?`, key)
	if err != nil {
		dbErr(w, err)
		return
	}
	n, _ := res.RowsAffected()
	writeJSON(w, http.StatusOK, deletedResponse{Deleted: n})
}

type adminMatchEntry struct {
	Folder  string `json:"folder"`
	MediaID int    `json:"mediaId"`
	Manual  bool   `json:"manual"`
	Source  string `json:"source"`
	Title   string `json:"title"` // from the media cache, "" when unresolved
}

// adminMatchesResponse is one page of catalog match rows plus the total count.
type adminMatchesResponse struct {
	Total   int               `json:"total"`
	Entries []adminMatchEntry `json:"entries"`
}

// cachedTitle resolves a match row's display title from the media cache
// (stale entries included - this is display only). "" when nothing cached.
func (s *Server) cachedTitle(source string, mediaID int) string {
	if mediaID == 0 {
		return ""
	}
	key := fmt.Sprintf("media:%d", mediaID)
	if kind, ok := strings.CutPrefix(source, "tmdb:"); ok {
		key = fmt.Sprintf("tmdb:media:%s:%d", kind, mediaID)
	}
	var payload string
	if err := s.DB.QueryRow(`SELECT payload FROM anilist_cache WHERE key = ?`, key).Scan(&payload); err != nil {
		return ""
	}
	var m struct {
		Title struct {
			Romaji  string `json:"romaji"`
			English string `json:"english"`
		} `json:"title"`
	}
	if json.Unmarshal([]byte(payload), &m) != nil {
		return ""
	}
	if m.Title.Romaji != "" {
		return m.Title.Romaji
	}
	return m.Title.English
}

// handleAdminMatches pages through one server's catalog match rows.
// GET /api/admin/matches?serverId=&source=&filter=all|matched|unmatched|manual&q=&offset=&limit=
//
// @Summary      List catalog matches
// @Description  Pages through one server's catalog match rows, optionally filtered and searched (admin only).
// @Tags         Admin
// @Produce      json
// @Param        serverId  query     int     true   "server id"
// @Param        source    query     string  false  "only rows matched by this source (exact, e.g. anilist); absent = every source"
// @Param        filter    query     string  false  "all | matched | unmatched | manual"
// @Param        q         query     string  false  "folder substring filter"
// @Param        offset    query     int     false  "row offset"
// @Param        limit     query     int     false  "page size (default 50, max 200)"
// @Success      200  {object}  adminMatchesResponse
// @Failure      400  {object}  ErrorResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/matches [get]
func (s *Server) handleAdminMatches(w http.ResponseWriter, r *http.Request) {
	serverID, _ := strconv.ParseInt(r.URL.Query().Get("serverId"), 10, 64)
	if serverID == 0 {
		writeErr(w, http.StatusBadRequest, "serverId required")
		return
	}
	where := `server_id = ?`
	args := []any{serverID}
	// Has, not != "": a row without a source is a source of its own
	if r.URL.Query().Has("source") {
		where += ` AND source = ?`
		args = append(args, r.URL.Query().Get("source"))
	}
	switch r.URL.Query().Get("filter") {
	case "", "all":
	case "matched":
		where += ` AND media_id != 0`
	case "unmatched":
		where += ` AND media_id = 0 AND manual = 0`
	case "manual":
		where += ` AND manual = 1`
	default:
		writeErr(w, http.StatusBadRequest, "invalid filter")
		return
	}
	if q := r.URL.Query().Get("q"); q != "" {
		where += ` AND folder LIKE '%' || ? || '%' ESCAPE '\'`
		args = append(args, escapeLike(q))
	}
	offset, limit := pageParams(r)
	total := 0
	if err := s.DB.QueryRow(`SELECT COUNT(*) FROM catalog_matches WHERE `+where, args...).Scan(&total); err != nil {
		dbErr(w, err)
		return
	}
	rows, err := s.DB.Query(`SELECT folder, media_id, manual, source FROM catalog_matches
		WHERE `+where+` ORDER BY folder LIMIT ? OFFSET ?`, append(args, limit, offset)...)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	entries := []adminMatchEntry{}
	for rows.Next() {
		var e adminMatchEntry
		if err := rows.Scan(&e.Folder, &e.MediaID, &e.Manual, &e.Source); err != nil {
			dbErr(w, err)
			return
		}
		entries = append(entries, e)
	}
	if rows.Err() != nil {
		dbErr(w, rows.Err())
		return
	}
	// titles resolve per page (bounded by the limit cap), not per table
	for i := range entries {
		entries[i].Title = s.cachedTitle(entries[i].Source, entries[i].MediaID)
	}
	writeJSON(w, http.StatusOK, adminMatchesResponse{Total: total, Entries: entries})
}

// handleAdminTTL sets the cache TTL overrides in hours (0 = default).
// PUT /api/admin/ttl {"tmdbH":24} (only the keys present are written)
//
// @Summary      Set cache TTL overrides
// @Description  Sets the cache TTL overrides in hours, 0..720 (0 = default), admin only. Only the keys present in the body are written; absent keys keep their stored value.
// @Tags         Admin
// @Accept       json
// @Produce      json
// @Param        request  body      adminTTLRequest  true  "TTL overrides in hours; keys left out keep their value"
// @Success      200  {object}  OkResponse
// @Failure      400  {object}  ErrorResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      415  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/ttl [put]
func (s *Server) handleAdminTTL(w http.ResponseWriter, r *http.Request) {
	// only the keys the body names are written, so a client changing one
	// cache does not pin the other defaults as explicit overrides
	var in adminTTLRequest
	if !readJSON(w, r, &in) {
		return
	}
	keys := map[string]*int{"ttl_anilist_h": in.AnilistH, "ttl_tmdb_h": in.TmdbH, "ttl_plex_h": in.PlexH}
	for _, v := range keys {
		if v != nil && (*v < 0 || *v > 720) {
			writeErr(w, http.StatusBadRequest, "hours must be 0..720 (0 = default)")
			return
		}
	}
	for k, v := range keys {
		if v == nil {
			continue
		}
		if err := db.SetSetting(s.DB, k, strconv.Itoa(*v)); err != nil {
			dbErrDetail(w, "save "+k, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// handleAdminIndexConfig sets one server's crawler interval/budget
// (0 = default).
// PUT /api/admin/index/{id}/config {"intervalMin":5,"batch":20}
//
// @Summary      Set index crawler config
// @Description  Sets one server's crawler interval and per-crawl budget, 0 = default (admin only).
// @Tags         Admin
// @Accept       json
// @Produce      json
// @Param        id       path      int     true  "server id"
// @Param        request  body      object  true  "intervalMin and batch"
// @Success      200  {object}  OkResponse
// @Failure      400  {object}  ErrorResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      415  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/index/{id}/config [put]
func (s *Server) handleAdminIndexConfig(w http.ResponseWriter, r *http.Request) {
	id := pathID(r)
	var in struct {
		IntervalMin int `json:"intervalMin"`
		Batch       int `json:"batch"`
	}
	if !readJSON(w, r, &in) {
		return
	}
	if in.IntervalMin < 0 || in.IntervalMin > crawlMaxInterval || in.Batch < 0 || in.Batch > crawlMaxBatch {
		writeErr(w, http.StatusBadRequest,
			fmt.Sprintf("intervalMin must be 0..%d, batch 0..%d (0 = default)", crawlMaxInterval, crawlMaxBatch))
		return
	}
	for k, v := range map[string]int{fmt.Sprintf("crawl_interval_min:%d", id): in.IntervalMin, fmt.Sprintf("crawl_batch:%d", id): in.Batch} {
		if err := db.SetSetting(s.DB, k, strconv.Itoa(v)); err != nil {
			dbErrDetail(w, "save "+k, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// handleAdminMatchDelete removes one catalog match row, manual or not
// (explicit single-row admin action). The folder re-appears as pending on
// the next catalog poll and gets matched automatically again.
// DELETE /api/admin/matches?serverId=&folder=<full path>
//
// @Summary      Delete catalog match
// @Description  Removes one catalog match row, manual or automatic (admin only). The folder re-appears as pending and is rematched automatically.
// @Tags         Admin
// @Produce      json
// @Param        serverId  query     int     true  "server id"
// @Param        folder    query     string  true  "full folder path"
// @Success      200  {object}  deletedResponse
// @Failure      400  {object}  ErrorResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/matches [delete]
func (s *Server) handleAdminMatchDelete(w http.ResponseWriter, r *http.Request) {
	serverID, _ := strconv.ParseInt(r.URL.Query().Get("serverId"), 10, 64)
	folder := r.URL.Query().Get("folder")
	if serverID == 0 || folder == "" {
		writeErr(w, http.StatusBadRequest, "serverId and folder required")
		return
	}
	res, err := s.DB.Exec(`DELETE FROM catalog_matches WHERE server_id = ? AND folder = ?`, serverID, folder)
	if err != nil {
		dbErr(w, err)
		return
	}
	n, _ := res.RowsAffected()
	writeJSON(w, http.StatusOK, deletedResponse{Deleted: n})
}

// logLevelRequest sets the runtime log level.
type logLevelRequest struct {
	Level string `json:"level" example:"debug"`
}

// handleAdminLogLevel switches the runtime log level (trace|debug|info|warn|error).
// PUT /api/admin/loglevel {level}
//
// @Summary      Set log level
// @Description  Switches the runtime log level (admin only): trace, debug, info, warn or error. Takes effect immediately without a restart and controls what the live-log stream emits.
// @Tags         Admin
// @Accept       json
// @Produce      json
// @Param        request  body      logLevelRequest  true  "log level"
// @Success      200  {object}  logLevelRequest
// @Failure      400  {object}  ErrorResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/loglevel [put]
func (s *Server) handleAdminLogLevel(w http.ResponseWriter, r *http.Request) {
	var in logLevelRequest
	if !readJSON(w, r, &in) {
		return
	}
	switch strings.ToLower(strings.TrimSpace(in.Level)) {
	case "trace", "debug", "info", "warn", "error":
	default:
		writeErr(w, http.StatusBadRequest, "invalid level")
		return
	}
	if s.Logs == nil {
		writeErr(w, http.StatusBadRequest, "logging not configured")
		return
	}
	lvl := logbus.ParseLevel(in.Level)
	s.Logs.Level.Set(lvl)
	name := logbus.LevelString(lvl)
	slog.Info("log level changed", "level", name)
	writeJSON(w, http.StatusOK, logLevelRequest{Level: name})
}

// handleAdminLogStream streams backend log records to the admin as SSE: the
// buffered backlog first, then live records. What it emits follows the current
// log level (see handleAdminLogLevel).
//
// @Summary      Stream backend logs
// @Description  Streams backend log records to the admin as Server-Sent Events: the buffered recent backlog first, then live records. The volume follows the current log level.
// @Tags         Admin
// @Produce      text/event-stream
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/logs/stream [get]
func (s *Server) handleAdminLogStream(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	if s.Logs == nil {
		writeErr(w, http.StatusInternalServerError, "logging not configured")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")

	// subscribe before draining the backlog so nothing slips through the gap
	ch, unsubscribe := s.Logs.Subscribe()
	defer unsubscribe()
	for _, line := range s.Logs.Backlog() {
		fmt.Fprintf(w, "data: %s\n\n", line)
	}
	flusher.Flush()
	for {
		select {
		case <-r.Context().Done():
			return
		case msg := <-ch:
			fmt.Fprintf(w, "data: %s\n\n", msg)
			flusher.Flush()
		}
	}
}

// handleAdminIndexFlush drops the remote index of one server; the crawler
// rebuilds it from the root. Catalog matches are never touched.
// DELETE /api/admin/index/{id}
//
// @Summary      Flush server index
// @Description  Drops one server's remote index (admin only); the crawler rebuilds it from the root. Catalog matches are untouched.
// @Tags         Admin
// @Produce      json
// @Param        id  path  int  true  "server id"
// @Success      200  {object}  deletedResponse
// @Failure      401  {object}  ErrorResponse
// @Failure      403  {object}  ErrorResponse
// @Failure      500  {object}  ErrorResponse
// @Security     CookieAuth
// @Router       /api/admin/index/{id} [delete]
func (s *Server) handleAdminIndexFlush(w http.ResponseWriter, r *http.Request) {
	res, err := s.DB.Exec(`DELETE FROM remote_index WHERE server_id = ?`, pathID(r))
	if err != nil {
		dbErr(w, err)
		return
	}
	n, _ := res.RowsAffected()
	writeJSON(w, http.StatusOK, deletedResponse{Deleted: n})
}
