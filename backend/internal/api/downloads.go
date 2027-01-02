package api

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ch4d1/weebsync/internal/auth"
	"github.com/ch4d1/weebsync/internal/db"
	"github.com/ch4d1/weebsync/internal/transfer"
)

// @Summary  List downloads
// @Description Lists the authenticated user's downloads (most recent first, up to 500).
// @Tags     Downloads
// @Produce  json
// @Success  200 {array} transfer.Download
// @Failure  401 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads [get]
func (s *Server) handleDownloadsList(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	// a finished row's last update is the moment it ended (landed, failed or
	// was cancelled): the status change is its last write
	rows, err := s.DB.Query(`SELECT id, user_id, server_id, remote_path, local_path, size, transferred, status, error, error_code, rate_limit, attempts, retry_at, replace_old, queue_pos, created_at,
		CASE WHEN status IN ('done', 'error', 'canceled') THEN COALESCE(updated_at, '') ELSE '' END
		FROM downloads WHERE user_id = ? ORDER BY id DESC LIMIT 500`, u.ID)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	// the measured rate lives with the worker, not in the row: without it a
	// poll of this list would reset every running download's rate to zero
	// between two frames of the event stream
	rates := s.Transfers.RunningRates()
	list := []transfer.Download{}
	for rows.Next() {
		var d transfer.Download
		if err := rows.Scan(&d.ID, &d.UserID, &d.ServerID, &d.RemotePath, &d.LocalPath, &d.Size,
			&d.Transferred, &d.Status, &d.Error, &d.ErrorCode, &d.RateLimit, &d.Attempts, &d.RetryAt, &d.ReplaceOld, &d.QueuePos, &d.CreatedAt, &d.FinishedAt); err != nil {
			dbErr(w, err)
			return
		}
		if d.Status == "running" {
			d.BytesPerSec = rates[d.ID]
		}
		list = append(list, d)
	}
	if rows.Err() != nil {
		dbErr(w, rows.Err())
		return
	}
	writeJSON(w, http.StatusOK, list)
}

// SpeedHistoryResponse is returned by handleSpeedHistory.
type SpeedHistoryResponse struct {
	// bytes per second, one sample per second, oldest first
	Samples []int64 `json:"samples"`
	// unix second of the newest sample
	End int64 `json:"end"`
}

// @Summary  Download speed history
// @Description The authenticated user's total download rate over the last ten minutes, one sample per second, so a chart opened later starts full.
// @Tags     Downloads
// @Produce  json
// @Success  200 {object} SpeedHistoryResponse
// @Failure  401 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/speed [get]
func (s *Server) handleSpeedHistory(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	samples, end := s.Transfers.SpeedHistory(u.ID)
	writeJSON(w, http.StatusOK, SpeedHistoryResponse{Samples: samples, End: end})
}

// DownloadCreateRequest is the body of handleDownloadCreate.
type DownloadCreateRequest struct {
	ServerID   int64  `json:"serverId"`
	RemotePath string `json:"remotePath"`
	LocalPath  string `json:"localPath"` // relative to download root
	Flat       bool   `json:"flat"`      // no subfolder: files straight into localPath
}

// DownloadCreateResponse is returned by handleDownloadCreate.
type DownloadCreateResponse struct {
	Queued int     `json:"queued"`
	IDs    []int64 `json:"ids"`
	// why nothing was queued, when nothing was: without these a sync that had
	// nothing to do is indistinguishable from one that failed
	Skipped   int `json:"skipped,omitempty"`   // already at the target, same size
	Uploading int `json:"uploading,omitempty"` // still growing on the remote
	Filtered  int `json:"filtered,omitempty"`  // dropped by the language filter
}

// handleDownloadCreate queues a file, or syncs a directory (all missing files).
// @Summary  Queue download
// @Description Queues a single file, or syncs a directory (all missing files), from a remote server.
// @Tags     Downloads
// @Accept   json
// @Produce  json
// @Param    body body DownloadCreateRequest true "Download request"
// @Success  201 {object} DownloadCreateResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  409 {object} HostKeyConflict "SSH host key or FTPS certificate not trusted"
// @Failure  500 {object} ErrorResponse
// @Failure  502 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads [post]
func (s *Server) handleDownloadCreate(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	var in DownloadCreateRequest
	if !readJSON(w, r, &in) {
		return
	}
	if in.ServerID == 0 || in.RemotePath == "" {
		writeErr(w, http.StatusBadRequest, "serverId and remotePath required")
		return
	}
	if _, err := s.safeLocal(in.LocalPath); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := s.Transfers.Enqueue(u.ID, in.ServerID, in.RemotePath, in.LocalPath, nil, nil, false, in.Flat, false)
	if err != nil {
		writeEnqueueErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, enqueueResponse(res))
}

// writeEnqueueErr reports an Enqueue failure by its kind: a dial failure as
// writeDialErr does (409 with fingerprints for an untrusted host key, 404 for
// an unknown server, else 502), a failed queue write as the server's own 500.
func writeEnqueueErr(w http.ResponseWriter, err error) {
	if errors.Is(err, transfer.ErrQueueStore) {
		dbErr(w, err)
		return
	}
	writeDialErr(w, err)
}

// handleSyncOnce runs a ONE-OFF sync with the full auto-sync rename pipeline
// (template, Season-folder creation, language filter, Plex ordering) but without
// creating a persistent watch - "like auto-sync, just once". Used by the Sync
// button on upgrade/incomplete suggestions, whose SyncPlan already carries the
// right local target and template.
// @Summary  One-off sync with rename
// @Description Downloads a remote folder once, applying the same rename/template/language-filter as an auto-sync watch, without persisting a watch.
// @Tags     Downloads
// @Accept   json
// @Produce  json
// @Param    body body Watch true "Sync spec (remotePath, localPath, template, ...)"
// @Success  201 {object} DownloadCreateResponse
// @Failure  400 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  409 {object} HostKeyConflict "SSH host key or FTPS certificate not trusted"
// @Failure  500 {object} ErrorResponse
// @Failure  502 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/sync [post]
func (s *Server) handleSyncOnce(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	var in Watch
	if !readJSON(w, r, &in) {
		return
	}
	adminFields(u, &in, nil)
	if in.ServerID == 0 || in.RemotePath == "" {
		writeErr(w, http.StatusBadRequest, "serverId and remotePath required")
		return
	}
	if _, err := s.safeLocal(in.LocalPath); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	var owned int
	if err := s.DB.QueryRow(`SELECT COUNT(*) FROM servers WHERE id = ? AND user_id = ?`, in.ServerID, u.ID).Scan(&owned); err != nil {
		dbErr(w, err)
		return
	}
	if owned == 0 {
		writeErr(w, http.StatusNotFound, "server not found")
		return
	}
	in.UserID = u.ID
	if in.Mode == "" {
		in.Mode = "template"
	}
	// same enqueue as a watch check, minus persistence: rename via watchNameFn,
	// language filter via watchLangFilter, subfolder off when the template owns
	// the structure.
	res, err := s.Transfers.Enqueue(u.ID, in.ServerID, in.RemotePath, in.LocalPath,
		s.watchNameFn(in), s.watchLangFilter(in), true, !in.Subfolder, in.ReplaceOld)
	if err != nil {
		writeEnqueueErr(w, err)
		return
	}
	// "like auto-sync, just once" has to include the last step of it: a Plex
	// playback preference queues every new download for the post-index stream
	// selection. There is no watch to read the preference back from, so the
	// queue row carries it.
	if in.PlexAudioLang != "" || in.PlexSubLang != "" {
		for _, dl := range res.IDs {
			// the download is queued already; losing the preference only
			// leaves the stream choice to Plex's defaults, so say so and go on
			if _, err := s.DB.Exec(`INSERT OR IGNORE INTO plex_stream_queue (download_id, plex_audio_lang, plex_sub_lang) VALUES (?, ?, ?)`,
				dl, in.PlexAudioLang, in.PlexSubLang); err != nil {
				slog.Warn("plex stream preference not queued", "download", dl, "err", err)
			}
		}
	}
	writeJSON(w, http.StatusCreated, enqueueResponse(res))
}

// enqueueResponse carries the counters through, so the UI can say why a sync
// queued nothing rather than leaving the user with a bare zero.
func enqueueResponse(res transfer.EnqueueResult) DownloadCreateResponse {
	ids := res.IDs
	if ids == nil {
		ids = []int64{} // nothing queued: an empty list, not null
	}
	return DownloadCreateResponse{
		Queued: len(ids), IDs: ids,
		Skipped: res.Skipped, Uploading: res.Uploading, Filtered: res.Filtered,
	}
}

// DownloadsCancelRequest is the body of handleDownloadsCancel.
type DownloadsCancelRequest struct {
	IDs []int64 `json:"ids"`
}

// CancelResponse reports how many downloads were canceled.
type CancelResponse struct {
	Canceled int `json:"canceled"`
}

// handleDownloadsCancel cancels a batch of downloads (undo for an
// accidental sync click); done/errored entries are skipped silently.
// @Summary  Cancel downloads
// @Description Cancels a batch of downloads by id; done, errored, or canceled entries are skipped silently.
// @Tags     Downloads
// @Accept   json
// @Produce  json
// @Param    body body DownloadsCancelRequest true "Download ids to cancel"
// @Success  200 {object} CancelResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/cancel [post]
func (s *Server) handleDownloadsCancel(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	var in DownloadsCancelRequest
	if !readJSON(w, r, &in) {
		return
	}
	canceled := 0
	for _, id := range in.IDs {
		if s.Transfers.Cancel(u.ID, id) == nil {
			canceled++
		}
	}
	writeJSON(w, http.StatusOK, CancelResponse{Canceled: canceled})
}

// DownloadsReorderRequest is the body of handleDownloadsReorder.
type DownloadsReorderRequest struct {
	IDs []int64 `json:"ids"` // every queued download of the caller, in the new order
}

// handleDownloadsReorder sets the order in which the caller's queued downloads
// start. Only the positions the caller's own rows hold are permuted, so a
// reorder never moves anything ahead of another user's files.
// @Summary  Reorder queue
// @Description Sets the start order of the caller's queued downloads. ids must list exactly the caller's queued downloads; 409 when the queue changed in the meantime.
// @Tags     Downloads
// @Accept   json
// @Produce  json
// @Param    body body DownloadsReorderRequest true "Queued download ids in the new order"
// @Success  200 {object} OkResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  409 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/reorder [post]
func (s *Server) handleDownloadsReorder(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	var in DownloadsReorderRequest
	if !readJSON(w, r, &in) {
		return
	}
	if len(in.IDs) == 0 {
		writeErr(w, http.StatusBadRequest, "ids required")
		return
	}
	switch err := s.Transfers.Reorder(u.ID, in.IDs); {
	case errors.Is(err, transfer.ErrQueueChanged):
		writeErr(w, http.StatusConflict, "queue changed")
	case err != nil:
		dbErr(w, err)
	default:
		writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
	}
}

// DownloadsBulkRequest is the body of handleDownloadsBulk.
type DownloadsBulkRequest struct {
	Action string  `json:"action"`
	IDs    []int64 `json:"ids"` // empty = every matching download
}

// BulkResponse reports how many downloads a bulk action affected.
type BulkResponse struct {
	Affected int64 `json:"affected"`
}

// handleDownloadsBulk applies pause/resume/cancel/delete to the caller's
// matching downloads - all of them, or only the given ids (multi-select).
// @Summary  Bulk download action
// @Description Applies pause, resume, cancel, or delete to the caller's matching downloads (all, or only the given ids).
// @Tags     Downloads
// @Accept   json
// @Produce  json
// @Param    body body DownloadsBulkRequest true "Bulk action and optional ids"
// @Success  200 {object} BulkResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/bulk [post]
func (s *Server) handleDownloadsBulk(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	var in DownloadsBulkRequest
	if !readJSON(w, r, &in) {
		return
	}
	var from []string
	var fn func(userID, id int64) error
	switch in.Action {
	case "pause":
		from, fn = []string{"running", "queued"}, s.Transfers.Pause
	case "resume":
		from, fn = []string{"paused"}, s.Transfers.Resume
		// explicit selection may also retry failed/canceled entries;
		// a global "resume all" must not resurrect the whole history
		if len(in.IDs) > 0 {
			from = []string{"paused", "error", "canceled"}
		}
	case "cancel":
		from, fn = []string{"running", "queued", "paused"}, s.Transfers.Cancel
	case "delete":
		from = []string{"done", "error", "canceled"}
	default:
		writeErr(w, http.StatusBadRequest, "invalid action")
		return
	}
	q := `user_id = ? AND status IN (?` + strings.Repeat(",?", len(from)-1) + `)`
	args := []any{u.ID}
	for _, f := range from {
		args = append(args, f)
	}
	if len(in.IDs) > 0 {
		q += ` AND id IN (?` + strings.Repeat(",?", len(in.IDs)-1) + `)`
		for _, id := range in.IDs {
			args = append(args, id)
		}
	}
	if in.Action == "delete" {
		res, err := s.DB.Exec(`DELETE FROM downloads WHERE `+q, args...)
		if err != nil {
			dbErr(w, err)
			return
		}
		n, _ := res.RowsAffected()
		writeJSON(w, http.StatusOK, BulkResponse{Affected: n})
		return
	}
	rows, err := s.DB.Query(`SELECT id FROM downloads WHERE `+q, args...)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			dbErr(w, err)
			return
		}
		ids = append(ids, id)
	}
	if rows.Err() != nil {
		dbErr(w, rows.Err())
		return
	}
	affected := 0
	for _, id := range ids {
		if fn(u.ID, id) == nil {
			affected++
		}
	}
	writeJSON(w, http.StatusOK, BulkResponse{Affected: int64(affected)})
}

// RateLimitRequest is the body of handleGlobalRateLimit and handleDownloadRateLimit.
type RateLimitRequest struct {
	RateLimit int64 `json:"rateLimit"`
}

// RateLimitResponse echoes the global rate limit set by handleGlobalRateLimit.
type RateLimitResponse struct {
	RateLimit int64 `json:"rateLimit"`
}

// handleGlobalRateLimit sets the global transfer limit (bytes/s, 0 =
// unlimited) without going through the full settings payload - the
// dashboard's quick control. Admin only.
// @Summary  Set global rate limit
// @Description Sets the global transfer rate limit in bytes/s (0 = unlimited). Admin only.
// @Tags     Downloads
// @Accept   json
// @Produce  json
// @Param    body body RateLimitRequest true "Global rate limit in bytes/s"
// @Success  200 {object} RateLimitResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  403 {object} ErrorResponse "admin only"
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/ratelimit [put]
func (s *Server) handleGlobalRateLimit(w http.ResponseWriter, r *http.Request) {
	var in RateLimitRequest
	if !readJSON(w, r, &in) {
		return
	}
	if in.RateLimit < 0 {
		writeErr(w, http.StatusBadRequest, "rateLimit must be >= 0")
		return
	}
	if err := db.SetSetting(s.DB, "global_rate_limit", strconv.FormatInt(in.RateLimit, 10)); err != nil {
		dbErr(w, err)
		return
	}
	s.Transfers.SettingsChanged()
	// spelled out rather than converted from `in`: request and response are
	// two documented API types that happen to line up today, and a conversion
	// would break the moment either grows a field
	//nolint:staticcheck // S1016: the shared shape is a coincidence, not a contract
	writeJSON(w, http.StatusOK, RateLimitResponse{RateLimit: in.RateLimit})
}

// downloadAction wraps a single-download state transition (pause/resume/cancel)
// keyed by the {id} path segment.
// @Summary  Pause download
// @Description Pauses a queued or running download owned by the caller.
// @Tags     Downloads
// @Produce  json
// @Param    id path int true "Download ID"
// @Success  200 {object} OkResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/{id}/pause [post]
//
// @Summary  Resume download
// @Description Resumes a paused download owned by the caller.
// @Tags     Downloads
// @Produce  json
// @Param    id path int true "Download ID"
// @Success  200 {object} OkResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  409 {object} ErrorResponse "another download for the same file is still queued, running or paused"
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/{id}/resume [post]
//
// @Summary  Cancel download
// @Description Cancels a download owned by the caller.
// @Tags     Downloads
// @Produce  json
// @Param    id path int true "Download ID"
// @Success  200 {object} OkResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/{id}/cancel [post]
func (s *Server) downloadAction(fn func(userID, id int64) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u := auth.UserFrom(r.Context())
		id := pathID(r)
		if err := fn(u.ID, id); err != nil {
			status := http.StatusInternalServerError
			switch {
			case errors.Is(err, transfer.ErrNotFound):
				status = http.StatusNotFound
			case errors.Is(err, transfer.ErrTargetBusy):
				status = http.StatusConflict
			}
			writeErr(w, status, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
	}
}

// @Summary  Set download rate limit
// @Description Sets the transfer rate limit in bytes/s (0 = unlimited) for a single download owned by the caller.
// @Tags     Downloads
// @Accept   json
// @Produce  json
// @Param    id   path int              true "Download ID"
// @Param    body body RateLimitRequest true "Per-download rate limit in bytes/s"
// @Success  200 {object} OkResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/{id}/ratelimit [put]
func (s *Server) handleDownloadRateLimit(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	id := pathID(r)
	var in RateLimitRequest
	if !readJSON(w, r, &in) {
		return
	}
	if err := s.Transfers.SetRateLimit(u.ID, id, in.RateLimit); err != nil {
		if errors.Is(err, transfer.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err.Error())
			return
		}
		dbErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// @Summary  Delete download
// @Description Deletes a finished, errored, or canceled download owned by the caller.
// @Tags     Downloads
// @Produce  json
// @Param    id path int true "Download ID"
// @Success  200 {object} OkResponse
// @Failure  401 {object} ErrorResponse
// @Failure  409 {object} ErrorResponse "not found or still active"
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/downloads/{id} [delete]
func (s *Server) handleDownloadDelete(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	id := pathID(r)
	res, err := s.DB.Exec(`DELETE FROM downloads WHERE id = ? AND user_id = ?
		AND status IN ('done','error','canceled')`, id, u.ID)
	if err != nil {
		dbErr(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusConflict, "not found or still active")
		return
	}
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// sseHeartbeat is how often the event stream sends a comment line while no
// event is due. Reverse proxies cut a response that stays silent for their
// read timeout (nginx and Traefik default to 60 s). A var so tests can shorten it.
var sseHeartbeat = 20 * time.Second

// handleEvents streams download progress as SSE.
// @Summary  Stream download events
// @Description Streams download progress for the authenticated user as Server-Sent Events.
// @Tags     Downloads
// @Produce  text/event-stream
// @Failure  401 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/events [get]
func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	u := auth.UserFrom(r.Context())
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no") // nginx would hold small events back
	ch, unsubscribe := s.Transfers.Subscribe()
	defer unsubscribe()
	fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()
	beat := time.NewTicker(sseHeartbeat)
	defer beat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-beat.C:
			fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		case msg := <-ch:
			// events carry userId; only forward the user's own
			if !ownsEvent(msg, u.ID) {
				continue
			}
			fmt.Fprintf(w, "data: %s\n\n", msg)
			flusher.Flush()
		}
	}
}
