// Package transfer runs the download queue: worker pool, throttling,
// resume, sync and SSE progress events.
package transfer

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/ch4d1/weebsync/internal/remote"
	"github.com/ch4d1/weebsync/internal/rename"
	"golang.org/x/time/rate"
)

// Dialer opens a connection for a user's stored server config.
type Dialer func(userID, serverID int64) (remote.Client, string, error)

type Download struct {
	ID          int64  `json:"id"`
	UserID      int64  `json:"userId"`
	ServerID    int64  `json:"serverId"`
	RemotePath  string `json:"remotePath"`
	LocalPath   string `json:"localPath"`
	Size        int64  `json:"size"`
	Transferred int64  `json:"transferred"`
	Status      string `json:"status" enums:"queued,running,paused,done,error,canceled"`
	Error       string `json:"error,omitempty"`
	// ErrorCode classifies Error into a stable machine-readable reason
	// (see classifyError): permission_denied, disk_full, read_only, rename_failed,
	// auth_failed, foreign_target, host_key, plain_ftp, blocked_host; empty when
	// the failure is not one we recognize.
	ErrorCode   string `json:"errorCode,omitempty"`
	RateLimit   int64  `json:"rateLimit"`
	BytesPerSec int64  `json:"bytesPerSec,omitempty"`
	// Attempts counts the failures behind this row so far, RetryAt (unix
	// seconds) says when the next attempt may start. A row waiting for its
	// next attempt stays queued and keeps Error/ErrorCode, so the UI can say
	// what went wrong and how long the wait is.
	Attempts int   `json:"attempts,omitempty"`
	RetryAt  int64 `json:"retryAt,omitempty"`
	// ReplaceOld: once this file is in place, the older copy of the same
	// episode next to it is moved out of the way (an upgrade sync).
	ReplaceOld bool `json:"replaceOld,omitempty"`
	// QueuePos orders the queue: the scheduler starts the lowest first.
	QueuePos  int64  `json:"queuePos"`
	CreatedAt string `json:"createdAt"`
	// FinishedAt is when a finished row (done, error, canceled) ended (UTC,
	// as SQLite writes it), for "new here" and the history; empty while it
	// is still on its way. Only the list fills it.
	FinishedAt string `json:"finishedAt,omitempty"`
}

type running struct {
	userID    int64  // owner, so the in-memory pause/cancel path stays user-scoped
	localPath string // target, so no second row for it starts alongside
	cancel    context.CancelFunc
	paused    bool // pause vs. hard cancel, checked when the ctx fires
	limiter   *rate.Limiter
	bps       int64 // last measured rate, for the aggregate status endpoint
}

type Manager struct {
	DB           *sql.DB
	Dial         Dialer
	DownloadRoot string
	// Roots is the allowlist of local roots a target path may live under
	// (arbitrary media mounts). Empty falls back to [DownloadRoot]. Set it
	// directly only before the manager is in use; afterwards SetRoots, since
	// workers and Enqueue read it concurrently.
	Roots []string
	// OnFinished is called when a download reaches done/error (for push
	// notifications); may be nil.
	OnFinished func(d *Download)

	global *rate.Limiter

	mu       sync.Mutex
	active   map[int64]*running
	subs     map[chan string]struct{}
	wake     chan struct{}
	maxConc  int
	stopping bool
	wg       sync.WaitGroup

	speeds speedHistory

	// beforeStart, when set (tests only), runs in startDownload between reading
	// the row and claiming it - the window a concurrent pause or cancel hits.
	beforeStart func(id int64)
	// beforeInsert, when set (tests only), runs in Enqueue between the
	// duplicate check and the insert of a row.
	beforeInsert func()
}

// ResolveLocal maps a target path to an absolute path under one of the allowed
// roots. An absolute path is accepted when it is under any root; anything else
// is treated as legacy/relative and resolved under the first (primary) root.
// This keeps arbitrary media mounts reachable without exposing the whole
// filesystem, and stays backward-compatible with root-relative watch targets.
func ResolveLocal(roots []string, p string) (string, error) {
	_, _, abs, err := resolveLocal(roots, p)
	return abs, err
}

func (m *Manager) roots() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.Roots) > 0 {
		return m.Roots
	}
	return []string{m.DownloadRoot}
}

// SetRoots replaces the root allowlist while downloads may be resolving
// targets against it. The slice is never modified after this, so readers may
// keep using the one they got.
func (m *Manager) SetRoots(roots []string) {
	m.mu.Lock()
	m.Roots = roots
	m.mu.Unlock()
}

func NewManager(db *sql.DB, dial Dialer, downloadRoot string) *Manager {
	m := &Manager{
		DB: db, Dial: dial, DownloadRoot: downloadRoot,
		active: map[int64]*running{},
		subs:   map[chan string]struct{}{},
		wake:   make(chan struct{}, 1),
	}
	m.reloadSettings()
	// crashed mid-transfer? back to the queue. Left 'running', nothing would
	// ever pick them up again.
	if _, err := db.Exec(`UPDATE downloads SET status = 'queued' WHERE status = 'running'`); err != nil {
		slog.Error("interrupted downloads not requeued", "err", err)
	}
	go m.loop()
	go m.speedLoop()
	return m
}

// ── settings ────────────────────────────────────────────────

func (m *Manager) setting(key string, def int64) int64 {
	var v string
	if err := m.DB.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&v); err != nil {
		return def
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return def
	}
	return n
}

// clampInt narrows an int64 setting to a non-negative int without wrapping on
// 32-bit builds. ponytail: MaxInt32 ceiling is far above any real concurrency/rate value.
func clampInt(v int64) int {
	const maxInt32 = 1<<31 - 1
	if v < 0 {
		return 0
	}
	if v > maxInt32 {
		return maxInt32
	}
	return int(v)
}

func (m *Manager) reloadSettings() {
	conc := m.setting("max_concurrent", 3)
	limit := m.setting("global_rate_limit", 0)
	m.mu.Lock()
	m.maxConc = clampInt(conc)
	if limit <= 0 {
		m.global = nil
	} else if m.global == nil {
		m.global = newLimiter(limit)
	} else {
		m.global.SetLimit(rate.Limit(limit))
		m.global.SetBurst(max(clampInt(limit), 32*1024))
	}
	m.mu.Unlock()
}

// SettingsChanged is called by the API after settings writes.
func (m *Manager) SettingsChanged() {
	m.reloadSettings()
	m.Wake()
}

func (m *Manager) Wake() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

// ── queue loop ──────────────────────────────────────────────

func (m *Manager) loop() {
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-m.wake:
		case <-tick.C:
		}
		m.startPending()
	}
}

func (m *Manager) startPending() {
	m.mu.Lock()
	free := m.maxConc - len(m.active)
	stopping := m.stopping
	m.mu.Unlock()
	if stopping || free <= 0 {
		return
	}
	// retry_at gates a row that failed and is waiting out its backoff. The
	// clock comes from Go rather than SQLite's strftime: one source of "now"
	// for the queue and the tests, and no column-affinity surprises.
	rows, err := m.DB.Query(`SELECT id FROM downloads WHERE status = 'queued' AND retry_at <= ? ORDER BY queue_pos, id LIMIT ?`,
		time.Now().Unix(), free)
	if err != nil {
		return
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) != nil {
			continue // id 0 would start a download that does not exist
		}
		ids = append(ids, id)
	}
	if rows.Err() != nil {
		return // the rows already read still start next tick; the rest follow
	}
	for _, id := range ids {
		m.startDownload(id)
	}
}

// targetActiveLocked reports whether a running download writes localPath.
// Caller holds mu.
func (m *Manager) targetActiveLocked(localPath string) bool {
	for _, r := range m.active {
		if r.localPath == localPath {
			return true
		}
	}
	return false
}

func (m *Manager) startDownload(id int64) {
	d, err := m.get(id)
	if err != nil {
		return
	}
	// re-check: the user may have paused/canceled between the queue query
	// and now - starting anyway would resurrect the download
	if d.Status != "queued" {
		return
	}
	if m.beforeStart != nil {
		m.beforeStart(id)
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &running{userID: d.UserID, localPath: d.LocalPath, cancel: cancel, limiter: newLimiter(d.RateLimit)}
	// registered and counted under mu together with the stopping check:
	// Shutdown either sees this worker in active (and cancels it) or this
	// start sees stopping, and the Add happens before Shutdown's Wait. A row
	// whose target another running row writes stays queued for a later tick:
	// both would append into the same .part.
	m.mu.Lock()
	if _, dup := m.active[id]; dup || m.stopping || m.targetActiveLocked(d.LocalPath) {
		m.mu.Unlock()
		cancel()
		return
	}
	m.active[id] = r
	m.wg.Add(1)
	m.mu.Unlock()

	// claim the row in one step: only a row that is still queued starts, so a
	// pause or cancel that reached the database since it was read sticks. The
	// start of this run and the bytes it resumes from go along, for the
	// history's duration and rate.
	claimed, err := m.DB.Exec(`UPDATE downloads SET status = 'running', error = '', error_code = '',
		started_at = datetime('now'), start_bytes = transferred, updated_at = datetime('now')
		WHERE id = ? AND status = 'queued'`, id)
	var n int64
	if err == nil {
		n, err = claimed.RowsAffected()
	}
	if err != nil || n == 0 {
		if err != nil {
			slog.Warn("download not started", "id", id, "err", err) // the next tick tries again
		}
		m.mu.Lock()
		delete(m.active, id)
		m.mu.Unlock()
		cancel()
		m.wg.Done()
		return
	}
	if cur, err := m.get(id); err == nil {
		m.publish(cur)
	}
	go func() {
		defer m.wg.Done()
		err := m.runDownload(ctx, d, r)
		m.mu.Lock()
		paused := r.paused
		stopping := m.stopping
		delete(m.active, id)
		m.mu.Unlock()
		switch {
		case err == nil:
			m.setStatus(id, "done", "", "")
		case paused:
			m.setStatus(id, "paused", "", "")
		case stopping && ctx.Err() != nil:
			// graceful shutdown: back to the queue, resumes from .part on restart
			m.setStatus(id, "queued", "", "")
		case ctx.Err() != nil:
			// a canceled run is not resumed: its partial file is only clutter,
			// and the next row for this target would find it
			m.removePart(id, d.LocalPath)
			m.setStatus(id, "canceled", "", "")
		case errors.Is(err, remote.ErrServerBusy):
			// waited for a free connection under the server's limit and did
			// not get one: nothing failed, so no attempt is spent. Back into
			// the queue as it was, for the next free slot
			m.execRetry("serverBusy", `UPDATE downloads SET status = 'queued', updated_at = datetime('now') WHERE id = ?`, id)
			if cur, gerr := m.get(id); gerr == nil {
				m.publish(cur)
			}
		default:
			code := classifyError(err)
			// a failure that clears up by itself (dropped connection, short
			// read) goes back into the queue behind a backoff instead of
			// ending the download; resume picks the .part file back up
			if RetryableCode(code) && m.retryLater(id, err, code) {
				break
			}
			slog.Warn("download failed", "id", id, "code", code, "err", err)
			m.setStatus(id, "error", err.Error(), code)
		}
		m.Wake()
	}()
}

// abandonGrace is how long a remote call left behind by a pause, cancel or
// shutdown may take to return by itself before its client is aborted. Most
// return within milliseconds; one that does not is stuck on a server whose
// transport is alive (keepalives answered) but whose SFTP side hangs, which no
// idle deadline catches. A var so tests can shorten it.
var abandonGrace = 60 * time.Second

// dialDetached runs the Dialer on its own goroutine so that a pause, cancel
// or shutdown ends the download while a dial still waits (for a pool slot, a
// slow handshake). A connection that arrives after that is closed unused.
func (m *Manager) dialDetached(ctx context.Context, d *Download) (remote.Client, error) {
	type dialed struct {
		c   remote.Client
		err error
	}
	ch := make(chan dialed, 1)
	go func() {
		c, _, err := m.Dial(d.UserID, d.ServerID)
		ch <- dialed{c, err}
	}()
	select {
	case r := <-ch:
		return r.c, r.err
	case <-ctx.Done():
		go func() {
			if r := <-ch; r.err == nil {
				r.c.Close()
			}
		}()
		return nil, ctx.Err()
	}
}

func (m *Manager) runDownload(ctx context.Context, d *Download, r *running) error {
	client, err := m.dialDetached(ctx, d)
	if err != nil {
		return err
	}
	// Every remote call below runs on its own goroutine (call), so a pause,
	// cancel or shutdown takes effect at once even while a stalled peer holds
	// the call - before, the worker sat in a blocked Read until the kernel gave
	// up on the connection. The call itself ends when it returns or at the
	// latest at the connection's idle deadline (remote.ioTimeout), or, if the
	// transport stays alive while the server never answers, when the client is
	// aborted after abandonGrace. A call still out when the download ends owns
	// the cleanup: closing a file or client under a running call would block
	// on it (pkg/sftp File.Close waits for the lock a running Read holds). Not
	// counted in wg: it touches no database, and Shutdown should not wait for
	// a dead peer.
	var opened io.ReadCloser    // the remote file, set by the Open call
	var abandoned chan struct{} // closed when an abandoned call returns
	call := func(op func()) error {
		done := make(chan struct{})
		go func() {
			op()
			close(done)
		}()
		select {
		case <-done:
			return nil
		case <-ctx.Done():
			abandoned = done
			return ctx.Err()
		}
	}
	defer func() {
		release := func() {
			if opened != nil {
				opened.Close()
			}
			client.Close()
		}
		if abandoned == nil {
			release()
			return
		}
		go func() {
			select {
			case <-abandoned:
			case <-time.After(abandonGrace):
				// stuck for good: tear the connection down, which fails the
				// call and lets a pooled lease give its slot back
				if a, ok := client.(remote.Aborter); ok {
					a.Abort()
				}
				<-abandoned
			}
			release()
		}()
	}()

	var size int64
	if cerr := call(func() { size, err = client.Size(d.RemotePath) }); cerr != nil {
		return cerr
	}
	if err != nil {
		return err
	}
	// progress columns for display; the terminal status goes through execRetry
	_, _ = m.DB.Exec(`UPDATE downloads SET size = ? WHERE id = ?`, size, d.ID)
	d.Size = size

	// self-heal a stale queue: a watch check runs minutes before its downloads
	// drain, and one that ran while the target disk was unmounted queues every
	// episode as "missing". By download time the disk is usually back and the
	// file is already present at full size - don't refetch over a good file.
	// A genuine new episode or a re-release (E15v2, different size) still fails
	// this check and downloads normally.
	local, err := OpenLocal(m.roots(), d.LocalPath)
	if err != nil {
		return err
	}
	defer local.Close()
	if fi, err := local.Root.Stat(local.Name); err == nil && fi.Mode().IsRegular() && fi.Size() == size {
		_, _ = m.DB.Exec(`UPDATE downloads SET transferred = ? WHERE id = ?`, size, d.ID)
		// self-heal skip: file already present at full size (stale queue)
		slog.Debug("download skipped", "id", d.ID, "reason", "already complete", "size", size)
		return nil
	}
	if err := m.guardReplace(d.UserID, local, d.LocalPath); err != nil {
		return err // before a byte is fetched for a file that may not land
	}

	part := local.Name + ".part"
	if err := local.Root.MkdirAll(filepath.Dir(part), 0o755); err != nil {
		return err
	}
	// Resume only what this row wrote itself. A .part says nothing about
	// where its bytes came from: one left by another row (a worse variant
	// that gave up, a remote file since replaced) would get this file's rest
	// appended - right size, mixed content. d.Transferred is this row's own
	// progress as last recorded (every second); the file may be ahead of it
	// by up to a second's worth, or behind it after a crash before a sync.
	var offset int64
	if fi, err := local.Root.Stat(part); err == nil {
		offset = min(fi.Size(), d.Transferred)
		if offset > size {
			offset = 0 // remote file changed, start over
		}
		if offset != fi.Size() {
			f, err := local.Root.OpenFile(part, os.O_WRONLY, 0)
			if err != nil {
				return err
			}
			terr := f.Truncate(offset)
			if err := f.Close(); terr == nil {
				terr = err
			}
			if terr != nil {
				return terr
			}
		}
	}
	if offset != d.Transferred {
		// progress and the history's start follow what is really resumed
		_, _ = m.DB.Exec(`UPDATE downloads SET transferred = ?, start_bytes = ? WHERE id = ?`, offset, offset, d.ID)
	}
	// From here the .part is this row's. Any other unfinished row for the
	// same file recorded progress on bytes that are no longer there: a retry
	// of it must start over, not resume on this row's bytes. Fail the
	// download rather than risk that - the next attempt tries again.
	if _, err := m.DB.Exec(`UPDATE downloads SET transferred = 0 WHERE local_path = ? AND id <> ?
		AND status IN ('queued','paused','error','canceled') AND transferred <> 0`, d.LocalPath, d.ID); err != nil {
		return err
	}

	if cerr := call(func() { opened, err = client.Open(d.RemotePath, offset) }); cerr != nil {
		return cerr
	}
	if err != nil {
		return err
	}

	dst, err := local.Root.OpenFile(part, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer dst.Close()

	// fetched per Read under mu: SetRateLimit and reloadSettings swap these
	// pointers concurrently (including nil ↔ *Limiter transitions)
	reader := &throttledReader{r: opened, ctx: ctx, limiters: func() []*rate.Limiter {
		m.mu.Lock()
		defer m.mu.Unlock()
		return []*rate.Limiter{m.global, r.limiter}
	}}

	transferred := offset
	lastReport := time.Now()
	lastBytes := transferred
	buf := make([]byte, 128*1024)
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var n int
		var rerr error
		if cerr := call(func() { n, rerr = reader.Read(buf) }); cerr != nil {
			return cerr
		}
		if n > 0 {
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return werr
			}
			transferred += int64(n)
		}
		if now := time.Now(); now.Sub(lastReport) >= time.Second {
			bps := int64(float64(transferred-lastBytes) / now.Sub(lastReport).Seconds())
			lastReport, lastBytes = now, transferred
			_, _ = m.DB.Exec(`UPDATE downloads SET transferred = ?, updated_at = datetime('now') WHERE id = ?`, transferred, d.ID)
			m.mu.Lock()
			r.bps = bps
			m.mu.Unlock()
			d.Transferred, d.BytesPerSec, d.Status = transferred, bps, "running"
			m.publish(d)
		}
		if errors.Is(rerr, io.EOF) {
			break
		}
		if rerr != nil {
			return rerr
		}
	}
	if err := dst.Sync(); err != nil {
		return err
	}
	// close before the rename, and mind the error. A network share (SMB, 9p,
	// several FUSE mounts) refuses to rename a file that is still open, and a
	// Close error left to the deferred call would be discarded - which is how
	// a short file takes the final name and passes for complete.
	if err := dst.Close(); err != nil {
		return err
	}
	_, _ = m.DB.Exec(`UPDATE downloads SET transferred = ? WHERE id = ?`, transferred, d.ID)
	// a dropped connection can surface as plain EOF (FTP data channel):
	// never rename a short file into place as if it were complete
	if transferred < size {
		return fmt.Errorf("incomplete transfer: %d of %d bytes", transferred, size)
	}
	// again at the last moment: the file may have arrived while this one ran
	if err := m.guardReplace(d.UserID, local, d.LocalPath); err != nil {
		return err
	}
	if err := local.Root.Rename(part, local.Name); err != nil {
		return err
	}
	slog.Info("download complete", "id", d.ID, "size", size)
	return nil
}

// ── public API used by handlers ─────────────────────────────

var ErrNotFound = fmt.Errorf("download not found")

// ErrTargetBusy: another download for the same local file is queued, running
// or paused. Two of them would append into one .part file.
var ErrTargetBusy = errors.New("another download for the same file is still in the queue")

// ErrForeignTarget: the target already holds a file the download's owner may
// not replace (see mayReplace).
var ErrForeignTarget = errors.New("a file is already at the target and only an admin may replace it")

// mayReplace reports whether userID may replace the file already at local (an
// absolute target): replacing what is in the shared library is an admin's
// call, but anyone may replace what their own download put there - the
// latest finished download for that path, since a later one by someone else
// replaced it.
func (m *Manager) mayReplace(userID int64, local string) (bool, error) {
	var ok bool
	err := m.DB.QueryRow(`SELECT EXISTS (SELECT 1 FROM users WHERE id = ? AND is_admin = 1)
		OR COALESCE((SELECT user_id FROM downloads WHERE local_path = ? AND status = 'done'
			ORDER BY updated_at DESC, id DESC LIMIT 1), 0) = ?`,
		userID, local, userID).Scan(&ok)
	return ok, err
}

// guardReplace fails with ErrForeignTarget when a regular file sits at the
// target and userID may not replace it. A database error fails it too.
func (m *Manager) guardReplace(userID int64, local *LocalPath, abs string) error {
	fi, err := local.Root.Stat(local.Name)
	if err != nil || !fi.Mode().IsRegular() {
		return nil // nothing to replace (a directory fails the rename by itself)
	}
	ok, err := m.mayReplace(userID, abs)
	if err != nil {
		return err
	}
	if !ok {
		return ErrForeignTarget
	}
	return nil
}

// ErrQueueStore marks an Enqueue failure in the local queue database rather
// than at the remote, so a handler can tell its own fault from the server's.
var ErrQueueStore = errors.New("download queue not written")

// VideoExt lists file extensions treated as episodes (upload guard,
// completeness checks).
var VideoExt = map[string]bool{".mkv": true, ".mp4": true, ".avi": true, ".ts": true, ".m2ts": true, ".webm": true, ".mov": true}

// BookExt lists file extensions counted as a manga or novel volume. Not part
// of the "still uploading" size check: volumes differ in size too much for a
// median to say anything.
var BookExt = map[string]bool{".cbz": true, ".cbr": true, ".epub": true, ".pdf": true, ".mobi": true, ".azw3": true}

// SubExt lists file extensions treated as a subtitle sitting beside a video.
// Such a file is a real, selectable subtitle track - the thing a release with
// burned-in subtitles cannot offer - so the quality scan counts it.
//
// ".idx" is deliberately absent: it is only the index half of a VobSub pair and
// names no language the ".sub" beside it does not.
var SubExt = map[string]bool{".ass": true, ".ssa": true, ".srt": true, ".sub": true, ".vtt": true}

// looksUploading reports whether a video file is probably still being
// uploaded: far smaller than its siblings in the same directory.
// ponytail: 50%-of-median heuristic; compression varies between episodes,
// but no episode drops from 1.4GB to 200MB. Needs >= 3 reference files.
func looksUploading(size int64, siblings []int64) bool {
	if len(siblings) < 3 {
		return false
	}
	s := append([]int64(nil), siblings...)
	slices.Sort(s)
	median := s[len(s)/2]
	return size < median/2
}

// seasonEpisodeRe reads the SxxEyy off a file name.
var seasonEpisodeRe = regexp.MustCompile(`(?i)S(\d+)E(\d+)`)

// episodeOf is a name's season and episode as one key, 0 without SxxEyy.
func episodeOf(name string) int {
	m := seasonEpisodeRe.FindStringSubmatch(name)
	if m == nil {
		return 0
	}
	se, _ := strconv.Atoi(m[1])
	ep, _ := strconv.Atoi(m[2])
	if ep == 0 {
		return 0
	}
	return se*10000 + ep
}

type sizedName struct {
	name string
	size int64
}

// presentUnderOtherName returns the video beside local that carries the same
// SxxEyy and exactly size bytes, "" when there is none. A changed name with
// unchanged bytes is a renamed release, not a new one. listed caches each
// directory's videos by episode for the rest of the check.
func (m *Manager) presentUnderOtherName(local string, size int64, listed map[string]map[int][]sizedName) string {
	key := episodeOf(filepath.Base(local))
	if key == 0 {
		return ""
	}
	dir := filepath.Dir(local)
	byEp, ok := listed[dir]
	if !ok {
		byEp = map[int][]sizedName{}
		listed[dir] = byEp
		if rooted, err := OpenLocal(m.roots(), dir); err == nil {
			if d, err := rooted.Root.Open(rooted.Name); err == nil {
				entries, _ := d.ReadDir(-1)
				d.Close()
				for _, e := range entries {
					k := episodeOf(e.Name())
					if k == 0 || !e.Type().IsRegular() || !VideoExt[strings.ToLower(filepath.Ext(e.Name()))] {
						continue
					}
					if fi, err := e.Info(); err == nil {
						byEp[k] = append(byEp[k], sizedName{e.Name(), fi.Size()})
					}
				}
			}
			rooted.Close()
		}
	}
	for _, f := range byEp[key] {
		if f.size == size {
			return f.name
		}
	}
	return ""
}

// Enqueue queues remotePath (file or directory, recursive) below localRel.
// nameFn, when non-nil, maps each remote file name to its local name (watch
// rename templates); existing files with matching size are skipped.
// sizeGuard skips video files that look mid-upload (see looksUploading);
// their count is returned as uploading so the caller can report them.
// The returned ids allow callers to offer an undo/cancel for the batch.
// flat writes a directory's files directly into localRel instead of
// creating a subfolder named after the remote directory (for building
// layouts like Title/Season 01/ from arbitrary remote names).
// langFilter, when non-nil, receives each file's full remote path and must
// return true for the file to be enqueued; false skips it. This lets watches
// sync only files whose name/folder carries a wanted dub/sub language tag.
// filtered counts video files present on the remote but skipped by langFilter
// whose local target does not yet exist - i.e. episodes waiting to appear in
// the wanted dub/sub language.
// replaceOld marks every queued row so that, once its file is in place, the
// older copy of the same episode beside it is moved out of the way.
// EnqueueResult says what became of the files a sync looked at. The counters
// are the difference between "nothing to do" and "something went wrong", which
// a bare list of queued ids cannot express: a caller that only reports len(IDs)
// tells the user "0 queued" and leaves them guessing.
type EnqueueResult struct {
	IDs       []int64
	Uploading int // still growing on the remote, so not fetched yet
	Filtered  int // skipped by the language filter
	// FilteredTargets: the local targets of the Filtered files, so a caller
	// can say which episodes wait for their language
	FilteredTargets []string
	Skipped         int // already present at the target, same size
	// Owned: files whose episode the library already holds under another
	// name, so they were not fetched (see EnqueueSkipping)
	Owned int
	// Skips: why files were not queued, at most maxSkips. Files that are
	// already there are only counted (Skipped), they are the normal case.
	Skips []Skip
}

// Skip is one file a check did not queue, and why.
type Skip struct {
	Path   string `json:"path"`
	Reason string `json:"reason" enums:"outside_roots,language,worse_variant,owned,uploading,queued,blocked,foreign_target"`
	Detail string `json:"detail,omitempty"` // worse_variant: the release kept instead
}

// maxSkips caps EnqueueResult.Skips: enough to explain a check, small enough
// to store with the watch.
const maxSkips = 50

func (r *EnqueueResult) skip(remote, reason, detail string) {
	if len(r.Skips) < maxSkips {
		r.Skips = append(r.Skips, Skip{Path: remote, Reason: reason, Detail: detail})
	}
}

func (m *Manager) Enqueue(userID, serverID int64, remotePath, localRel string, nameFn func(string) string, langFilter func(string) bool, sizeGuard, flat, replaceOld bool) (res EnqueueResult, err error) {
	return m.EnqueueSkipping(userID, serverID, remotePath, localRel, nameFn, langFilter, nil, sizeGuard, flat, replaceOld)
}

// EnqueueSkipping is Enqueue plus owned: given a file's local target, it
// reports whether that episode is already held elsewhere (a media server, a
// library manager), in which case the file is counted in Owned and not
// fetched. nil skips nothing.
func (m *Manager) EnqueueSkipping(userID, serverID int64, remotePath, localRel string, nameFn func(string) string, langFilter, owned func(string) bool, sizeGuard, flat, replaceOld bool) (res EnqueueResult, err error) {
	if nameFn == nil {
		nameFn = func(s string) string { return s }
	}
	client, _, err := m.Dial(userID, serverID)
	if err != nil {
		return res, err
	}
	defer client.Close()

	type job struct {
		remote, localRel, dir string
		size                  int64
	}
	var jobs []job
	dirSizes := map[string][]int64{} // per remote dir: sizes of all video files

	entries, listErr := client.List(remotePath)
	// a file: List errors (SFTP) or lists exactly itself (FTP)
	isFile := listErr != nil ||
		(len(entries) == 1 && !entries[0].IsDir && entries[0].Name == path.Base(remotePath))
	// a successful but empty listing is an empty directory, or a file whose
	// name the server took for a glob (vsftpd expands "x [1080p].mkv" to
	// nothing). A directory has no SIZE, so ask.
	if !isFile && listErr == nil && len(entries) == 0 {
		if _, serr := client.Size(remotePath); serr == nil {
			isFile = true
		}
	}
	if isFile {
		size, serr := client.Size(remotePath)
		if serr != nil {
			return res, fmt.Errorf("path is neither listable nor a file: %w", serr)
		}
		jobs = append(jobs, job{remotePath, path.Join(localRel, nameFn(path.Base(remotePath))), "", size})
	} else {
		var walk func(dir, rel string, depth int) error
		walk = func(dir, rel string, depth int) error {
			if depth > 16 {
				return fmt.Errorf("directory nesting too deep")
			}
			items, err := client.List(dir)
			if err != nil {
				return err
			}
			for _, e := range items {
				if e.IsDir {
					if err := walk(e.Path, path.Join(rel, e.Name), depth+1); err != nil {
						return err
					}
				} else {
					if VideoExt[strings.ToLower(path.Ext(e.Name))] {
						dirSizes[dir] = append(dirSizes[dir], e.Size)
					}
					jobs = append(jobs, job{e.Path, path.Join(rel, nameFn(e.Name)), dir, e.Size})
				}
			}
			return nil
		}
		base := path.Join(localRel, path.Base(remotePath))
		if flat {
			base = localRel
		}
		if err := walk(remotePath, base, 0); err != nil {
			return res, err
		}
	}

	// one writability probe per target directory, shared by every file in it
	probed := map[string]string{}

	// Two releases of the same episode - a JapDub and the GerJapDub that follows
	// days later - rename to the SAME local file. Fetching both is what made a
	// watch re-download an episode on every check: whichever variant sat at the
	// target, the other one was missing by size, so the two took turns
	// overwriting each other every interval, forever. Only the best variant per
	// target stays a candidate, so what ends up on disk is the better release
	// rather than the one checked last.
	best := map[string]*job{}
	var targets []string
	for _, j := range jobs {
		local, lerr := ResolveLocal(m.roots(), j.localRel)
		if lerr != nil {
			res.skip(j.remote, "outside_roots", "") // target outside the allowed roots
			continue
		}
		// language filter: skip files whose name/folder lacks the wanted dub/sub
		// tag; count a video as "waiting" when its target is not yet local (so a
		// version we already have in the right language doesn't inflate the count)
		if langFilter != nil && !langFilter(j.remote) {
			if VideoExt[strings.ToLower(path.Ext(j.remote))] {
				rooted, rerr := OpenLocal(m.roots(), local)
				if rerr != nil {
					res.Filtered++
					res.FilteredTargets = append(res.FilteredTargets, local)
					res.skip(j.remote, "language", "")
				} else if _, serr := rooted.Root.Stat(rooted.Name); serr != nil {
					res.Filtered++
					res.FilteredTargets = append(res.FilteredTargets, local)
					res.skip(j.remote, "language", "")
				}
				if rooted != nil {
					rooted.Close()
				}
			}
			continue
		}
		cur, seen := best[local]
		if !seen {
			jc := j
			best[local] = &jc
			targets = append(targets, local)
			continue
		}
		win, lose := j, *cur
		if !betterVariant(path.Base(j.remote), j.size, path.Base(cur.remote), cur.size) {
			win, lose = lose, j
		}
		*cur = win
		res.skip(lose.remote, "worse_variant", path.Base(win.remote))
		slog.Debug("variant dropped", "reason", "another release renames to the same file",
			"kept", logSafe(path.Base(win.remote)), "dropped", logSafe(path.Base(lose.remote)))
	}

	listed := map[string]map[int][]sizedName{} // per target dir, for presentUnderOtherName
	for _, local := range targets {
		j := *best[local]
		rooted, rerr := OpenLocal(m.roots(), local)
		if rerr != nil {
			res.skip(j.remote, "outside_roots", "")
			continue
		}
		// sync: skip files that already exist with the right size. Counted, so
		// the caller can say "already there" instead of a bare "0 queued"
		fi, serr := rooted.Root.Stat(rooted.Name)
		rooted.Close()
		if serr == nil && fi.Mode().IsRegular() && fi.Size() == j.size {
			res.Skipped++
			continue
		}
		// a file of another size is there: replacing it is the caller's only
		// when they are an admin or one of their own downloads put it there
		if serr == nil && fi.Mode().IsRegular() {
			ok, err := m.mayReplace(userID, local)
			if err != nil {
				m.Wake()
				return res, fmt.Errorf("%w: %w", ErrQueueStore, err)
			}
			if !ok {
				res.skip(j.remote, "foreign_target", "")
				continue
			}
		}
		// the uploader renamed the release ("x264" corrected to "h265"): the
		// same episode with the very same bytes lies beside the target under
		// its old name. Left alone rather than renamed, so the media server
		// keeps the item and its watched state
		if serr != nil && VideoExt[strings.ToLower(path.Ext(j.remote))] {
			if have := m.presentUnderOtherName(local, j.size, listed); have != "" {
				res.Skipped++
				slog.Debug("file already here under another name", "remote", logSafe(path.Base(j.remote)), "local", logSafe(have))
				continue
			}
		}
		// held elsewhere under another name. Only for a target that is not
		// there at all: one that is, is ours, and a re-release of it of
		// another size still replaces it as before
		if serr != nil && owned != nil && owned(local) {
			res.Owned++
			res.skip(j.remote, "owned", "")
			continue
		}
		// probably still being uploaded: wait for a later check
		if sizeGuard && VideoExt[strings.ToLower(path.Ext(j.remote))] && looksUploading(j.size, dirSizes[j.dir]) {
			res.Uploading++
			res.skip(j.remote, "uploading", "")
			continue
		}
		// skip duplicates already in the queue. A row waiting out a retry
		// backoff is queued, so a watch check that comes around while a
		// download is between attempts adds nothing - the existing row keeps
		// its .part file and its attempt count.
		//
		// The local target counts as a duplicate too, no matter who queued it or
		// where it comes from: two rows writing the same file append into one
		// .part, so the bytes interleave and whichever finishes second finds its
		// .part already renamed away. That surfaces as a rename failure on a
		// download that looked complete, and the file left behind is garbage.
		// betterVariant above only settles collisions inside a single check.
		var existing int
		if err := m.DB.QueryRow(`SELECT COUNT(*) FROM downloads
			WHERE status IN ('queued','running','paused')
			  AND ((user_id = ? AND server_id = ? AND remote_path = ?) OR local_path = ?)`,
			userID, serverID, j.remote, local).Scan(&existing); err != nil {
			m.Wake() // what was queued before the failure still runs
			return res, fmt.Errorf("%w: %w", ErrQueueStore, err)
		}
		if existing > 0 {
			res.skip(j.remote, "queued", "")
			continue
		}
		// skip a file whose last attempt failed for a reason that still holds. A
		// watch checks every interval, so an unwritable target used to be queued
		// again and again: the queue and the log filled with identical hopeless
		// entries, while the one thing that had to change - the permissions on
		// the target - was never said out loud. The probe is what lifts the
		// block: the moment the directory accepts a write the file becomes a
		// candidate again, without the user retrying every download by hand.
		if m.blocked(userID, serverID, j.remote, filepath.Dir(local), probed) {
			res.skip(j.remote, "blocked", "")
			continue
		}
		if m.beforeInsert != nil {
			m.beforeInsert()
		}
		// a new row joins the end of the queue. The duplicate check is repeated
		// in the insert itself: two requests at once (a double click) both pass
		// the check above before either inserts, and one statement is atomic
		ins, ierr := m.DB.Exec(`INSERT INTO downloads (user_id, server_id, remote_path, local_path, size, replace_old, queue_pos)
			SELECT ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(queue_pos), 0) + 1 FROM downloads)
			WHERE NOT EXISTS (SELECT 1 FROM downloads WHERE status IN ('queued','running','paused')
				AND ((user_id = ? AND server_id = ? AND remote_path = ?) OR local_path = ?))`,
			userID, serverID, j.remote, local, j.size, replaceOld, userID, serverID, j.remote, local)
		if ierr != nil {
			m.Wake()
			return res, fmt.Errorf("%w: %w", ErrQueueStore, ierr)
		}
		if n, err := ins.RowsAffected(); err == nil && n == 0 {
			res.skip(j.remote, "queued", "")
			continue
		}
		if id, lerr := ins.LastInsertId(); lerr == nil {
			res.IDs = append(res.IDs, id)
		}
	}
	m.Wake()
	return res, nil
}

// betterVariant reports whether one release wins over another as the source for
// the local file both of them rename to: higher resolution first, then the more
// complete dub, then the more complete sub, and a larger file as the last word.
//
// Both sides are judged by their names alone. That is weaker evidence than the
// measured tracks the upgrade suggestions compare, and deliberately so: this
// decision has to be made for every file of every check, before anything is
// downloaded, and it only has to order two releases of one episode against each
// other - not to state what either of them really carries. A tie leaves the
// first one found in place, so a check that changes nothing keeps its answer.
func betterVariant(name string, size int64, thanName string, thanSize int64) bool {
	if a, b := rename.Resolution(name), rename.Resolution(thanName); a != b {
		return a > b
	}
	dub, sub := rename.LangTags(name)
	thanDub, thanSub := rename.LangTags(thanName)
	if a, b := len(rename.Codes(dub)), len(rename.Codes(thanDub)); a != b {
		return a > b
	}
	if a, b := len(rename.Codes(sub)), len(rename.Codes(thanSub)); a != b {
		return a > b
	}
	return size > thanSize
}

// logSafe strips CR/LF so a remote file name cannot forge log lines.
func logSafe(s string) string {
	return strings.NewReplacer("\r", "", "\n", "").Replace(s)
}

// blocked reports whether the last attempt at remotePath failed for a reason no
// retry can fix and that reason still holds. probed caches the per-directory
// answer for the duration of one Enqueue, so a season folder costs one probe.
func (m *Manager) blocked(userID, serverID int64, remotePath, dir string, probed map[string]string) bool {
	var code, localPath string
	// no failed attempt (or an unreadable one) leaves the code empty: not blocked
	_ = m.DB.QueryRow(`SELECT error_code, local_path FROM downloads
		WHERE user_id = ? AND server_id = ? AND remote_path = ? AND status = 'error'
		ORDER BY id DESC LIMIT 1`, userID, serverID, remotePath).Scan(&code, &localPath)
	if RetryableCode(code) {
		return false
	}
	// A refused rename asks a different question than a refused write. The
	// directory is demonstrably fine - it took the whole download - and the
	// probe below only sees refusals the filesystem makes for every file. What
	// stops this one file is usually what already sits at the target name: a
	// copy owned by somebody else in a sticky directory, or one a media server
	// holds open. So the target itself is the condition: while it is there the
	// rename fails again, and the moment it is gone the next check tries anew.
	if code == ErrCodeRenameFailed {
		if local, err := OpenLocal(m.roots(), localPath); err == nil {
			_, serr := local.Root.Stat(local.Name)
			local.Close()
			if serr == nil {
				return true
			}
		}
	}
	still, ok := probed[dir]
	if !ok {
		local, err := OpenLocal(m.roots(), dir)
		if err != nil {
			still = classifyError(err)
		} else {
			still, _ = CheckWritableAt(local)
			local.Close()
		}
		probed[dir] = still
	}
	return still != ""
}

// Shutdown cancels all active downloads, requeues them (resume picks up the
// .part files after restart) and waits for the workers until ctx expires.
func (m *Manager) Shutdown(ctx context.Context) {
	m.mu.Lock()
	m.stopping = true
	for _, r := range m.active {
		r.cancel()
	}
	m.mu.Unlock()
	done := make(chan struct{})
	go func() { m.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

func (m *Manager) Pause(userID, id int64) error {
	m.mu.Lock()
	if r, ok := m.active[id]; ok && r.userID == userID {
		r.paused = true
		r.cancel()
		m.mu.Unlock()
		return nil
	}
	m.mu.Unlock()
	return m.setStatusOwned(userID, id, "paused", []string{"queued"})
}

func (m *Manager) Resume(userID, id int64) error {
	if err := m.setStatusOwned(userID, id, "queued", []string{"paused", "error", "canceled"}); err != nil {
		return err
	}
	m.Wake()
	return nil
}

func (m *Manager) Cancel(userID, id int64) error {
	m.mu.Lock()
	if r, ok := m.active[id]; ok && r.userID == userID {
		r.cancel()
		m.mu.Unlock()
		return nil
	}
	m.mu.Unlock()
	if err := m.setStatusOwned(userID, id, "canceled", []string{"queued", "paused", "error"}); err != nil {
		return err
	}
	// a canceled row is not resumed: drop its partial file, but only one it
	// wrote itself (progress of its own; a row that takes the .part over
	// zeroes everyone else's), never another row's
	if d, err := m.get(id); err == nil && d.Transferred > 0 {
		m.removePart(id, d.LocalPath)
	}
	return nil
}

// removePart deletes the .part file of a download that will not be resumed.
func (m *Manager) removePart(id int64, localPath string) {
	local, err := OpenLocal(m.roots(), localPath)
	if err != nil {
		return
	}
	defer local.Close()
	if err := local.Root.Remove(local.Name + ".part"); err != nil && !errors.Is(err, fs.ErrNotExist) {
		slog.Warn("partial file of a canceled download not removed", "id", id, "err", err)
	}
}

// ErrQueueChanged: a reorder named a different set of queued downloads than
// the user has now - a row started, finished or was added in between. The
// client reloads and asks again rather than having half its order applied.
var ErrQueueChanged = errors.New("queue changed")

// Reorder puts the user's queued downloads into the given order. It only
// permutes the positions those rows already hold, so a user can move their own
// files ahead of each other but never ahead of someone else's. ids must name
// exactly the user's queued downloads.
func (m *Manager) Reorder(userID int64, ids []int64) error {
	tx, err := m.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	rows, err := tx.Query(`SELECT id, queue_pos FROM downloads WHERE user_id = ? AND status = 'queued' ORDER BY queue_pos, id`, userID)
	if err != nil {
		return err
	}
	defer rows.Close()
	var slots []int64
	queued := map[int64]bool{}
	for rows.Next() {
		var id, pos int64
		if err := rows.Scan(&id, &pos); err != nil {
			return err
		}
		slots = append(slots, pos)
		queued[id] = true
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(ids) != len(slots) {
		return ErrQueueChanged
	}
	for _, id := range ids {
		if !queued[id] {
			return ErrQueueChanged
		}
		delete(queued, id) // a duplicate id is then missing on its second turn
	}
	for i, id := range ids {
		if _, err := tx.Exec(`UPDATE downloads SET queue_pos = ? WHERE id = ? AND user_id = ?`, slots[i], id, userID); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	for _, id := range ids {
		if d, err := m.get(id); err == nil {
			m.publish(d)
		}
	}
	return nil
}

// SetRateLimit updates a per-download limit (bytes/s, 0 = unlimited), live.
func (m *Manager) SetRateLimit(userID, id, bytesPerSec int64) error {
	res, err := m.DB.Exec(`UPDATE downloads SET rate_limit = ? WHERE id = ? AND user_id = ?`, bytesPerSec, id, userID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	m.mu.Lock()
	if r, ok := m.active[id]; ok {
		if bytesPerSec <= 0 {
			r.limiter = nil
		} else if r.limiter == nil {
			r.limiter = newLimiter(bytesPerSec)
		} else {
			r.limiter.SetLimit(rate.Limit(bytesPerSec))
			r.limiter.SetBurst(max(int(bytesPerSec), 32*1024))
		}
	}
	m.mu.Unlock()
	return nil
}

// RunningRates returns the last measured transfer rate per active download.
func (m *Manager) RunningRates() map[int64]int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	rates := make(map[int64]int64, len(m.active))
	for id, r := range m.active {
		rates[id] = r.bps
	}
	return rates
}

func (m *Manager) get(id int64) (*Download, error) {
	var d Download
	err := m.DB.QueryRow(`SELECT id, user_id, server_id, remote_path, local_path, size, transferred, status, error, error_code, rate_limit, attempts, retry_at, replace_old, queue_pos, created_at
		FROM downloads WHERE id = ?`, id).
		Scan(&d.ID, &d.UserID, &d.ServerID, &d.RemotePath, &d.LocalPath, &d.Size, &d.Transferred, &d.Status, &d.Error, &d.ErrorCode, &d.RateLimit, &d.Attempts, &d.RetryAt, &d.ReplaceOld, &d.QueuePos, &d.CreatedAt)
	if err != nil {
		return nil, ErrNotFound
	}
	return &d, nil
}

// execRetry runs a write that must not be silently lost. modernc SQLite
// serializes writers, so a concurrent worker/crawler/watch write can transiently
// return "database is locked"; a dropped terminal status update would strand a
// row as running (re-downloaded on the next restart). Retry a few times, then log.
func (m *Manager) execRetry(what, query string, args ...any) {
	var err error
	for attempt := 0; attempt < 4; attempt++ {
		if _, err = m.DB.Exec(query, args...); err == nil {
			return
		}
		if e := strings.ToLower(err.Error()); !strings.Contains(e, "locked") && !strings.Contains(e, "busy") {
			break // a non-contention error won't clear by retrying
		}
		time.Sleep(time.Duration(attempt+1) * 25 * time.Millisecond)
	}
	slog.Warn("db write failed", "op", what, "err", err)
}

// Error codes stored in downloads.error_code. They name a cause the user can
// act on; anything else stays empty and only carries its raw text.
const (
	ErrCodePermissionDenied = "permission_denied" // no write permission on the target
	ErrCodeDiskFull         = "disk_full"         // no space left on the target device
	ErrCodeReadOnly         = "read_only"         // target mounted read-only
	ErrCodeRenameFailed     = "rename_failed"     // the finished file cannot take its final name
	ErrCodeAuthFailed       = "auth_failed"       // the remote server rejected the login
	ErrCodeForeignTarget    = "foreign_target"    // the target holds a file the user may not replace
	ErrCodeHostKey          = "host_key"          // the SSH host key or FTPS certificate is not trusted (yet) or changed
	ErrCodePlainFTP         = "plain_ftp"         // the server is stored with unencrypted FTP
	ErrCodeBlockedHost      = "blocked_host"      // the server's address is one netguard refuses
)

// classifyError maps a transfer failure onto one of the error codes above.
//
// Matching goes exclusively through errors.Is and errors.As: the message text
// of an *fs.PathError is produced by the kernel and the Go runtime, differs
// between platforms and wrappers, and would silently stop matching the day
// either rewords it. Both walk the wrap chain instead, so a target wrapped in
// several layers still classifies.
//
// An unrecognized error yields "": the raw text is all we know, and inventing
// a code for it would make the UI explain a cause it cannot know.
func classifyError(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, syscall.ENOSPC):
		return ErrCodeDiskFull
	case errors.Is(err, syscall.EROFS):
		return ErrCodeReadOnly
	case errors.Is(err, remote.ErrAuthRejected):
		return ErrCodeAuthFailed
	case errors.Is(err, ErrForeignTarget):
		return ErrCodeForeignTarget
	case errors.Is(err, remote.ErrPlainFTP):
		return ErrCodePlainFTP
	case errors.Is(err, remote.ErrBlockedHost):
		return ErrCodeBlockedHost
	}
	var hk *remote.HostKeyError
	if errors.As(err, &hk) {
		return ErrCodeHostKey
	}
	// A refused rename is its own cause and needs its own answer: the directory
	// took every byte of the download, only the final swap was denied. Calling
	// that "no write permission" sends the user after a permission bit that is
	// already correct - the real reasons are a filesystem that cannot replace a
	// file atomically (SMB, NFS, mergerfs) or a target file owned by someone
	// else in a sticky directory.
	//
	// An *os.LinkError is the discriminator: nothing but the rename produces one
	// on this path. EBUSY and ETXTBSY are deliberately left unclassified - a
	// media server holding the target open lets go by itself, and an
	// unclassified failure is the one that gets retried.
	var link *os.LinkError
	if errors.As(err, &link) && !errors.Is(err, syscall.EBUSY) && !errors.Is(err, syscall.ETXTBSY) {
		return ErrCodeRenameFailed
	}
	if errors.Is(err, fs.ErrPermission) {
		return ErrCodePermissionDenied
	}
	return ""
}

// RetryableCode reports whether a failure with this error code is worth queuing
// again on its own. Permission, space, read-only, a refused rename and a
// rejected login are not: they last until a human changes something, and
// repeating them only buries the real problem under identical entries (a
// rejected login also counts against the server's intrusion protection). Nor
// is a connection the server's settings rule out: a host key awaiting review,
// plain FTP, a blocked address. An unclassified failure
// (a dropped connection, a short read, a target another process holds open) is
// retryable - those clear up by themselves.
func RetryableCode(code string) bool {
	return !slices.Contains([]string{ErrCodePermissionDenied, ErrCodeDiskFull, ErrCodeReadOnly, ErrCodeRenameFailed, ErrCodeAuthFailed, ErrCodeForeignTarget,
		ErrCodeHostKey, ErrCodePlainFTP, ErrCodeBlockedHost}, code)
}

// CheckWritableAt reports whether a download can finish in local.Name, as the
// classified reason why not ("" when it can). It performs the two filesystem
// operations a transfer really ends with rather than reading the mode bits: an
// ACL, a read-only mount or a full device all deny a write the bits appear to
// allow, and those are exactly the failures worth naming. A missing directory
// is created, which is what the first transfer into it would do anyway.
//
// The second operation is the one that used to be missing. Creating a file and
// replacing a file are not the same operation on every filesystem: a share
// (SMB, NFS) or a union mount (mergerfs) accepts the create and refuses the
// rename. Probing only the create declared such a target healthy, so every
// episode was downloaded in full before failing on its last step - and queued
// again at the next check, because the probe kept saying the directory was
// fine.
//
// Both probe files belong to us, so this sees a filesystem that cannot replace
// a file at all. It cannot see a single target refusing to be replaced because
// it belongs to somebody else - blocked() answers that one by looking at the
// target itself.
func CheckWritableAt(local *LocalPath) (string, error) {
	if err := local.Root.MkdirAll(local.Name, 0o755); err != nil {
		return classifyError(err), err
	}
	probe, err := probeFileAt(local)
	if err != nil {
		return classifyError(err), err
	}
	target, err := probeFileAt(local)
	if err != nil {
		local.Root.Remove(probe)
		return classifyError(err), err
	}
	if err := local.Root.Rename(probe, target); err != nil {
		local.Root.Remove(probe)
		local.Root.Remove(target)
		return classifyError(err), err
	}
	local.Root.Remove(target)
	return "", nil
}

// probeFileAt creates an empty, uniquely named probe file in local.Name and
// returns its root-relative path.
func probeFileAt(local *LocalPath) (string, error) {
	raw := make([]byte, 8)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	name := filepath.Join(local.Name, ".weebsync-probe-"+hex.EncodeToString(raw))
	f, err := local.Root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	if err := f.Close(); err != nil {
		local.Root.Remove(name)
		return "", err
	}
	return name, nil
}

// Retry pacing: the wait doubles with every failed attempt and holds at
// retryCap, and after retryLimit attempts the download gives up for good.
//
// Doubling is what makes one policy fit two very different failures: a blip
// is over before the third attempt, while a server that is down for an hour
// is asked once every five minutes instead of once a second. The limit is
// what keeps the queue honest - a remote file that was deleted classifies as
// transient (there is no code for "gone"), and without a ceiling it would be
// fetched forever.
const (
	retryLimit = 10
	retryBase  = 5 * time.Second
	retryCap   = 5 * time.Minute
)

// backoffFor is the wait before attempt number attempts+1: retryBase doubled
// once per attempt so far, never longer than retryCap.
func backoffFor(attempts int) time.Duration {
	if attempts < 1 {
		attempts = 1
	}
	if attempts > 20 {
		return retryCap // beyond this the shift below would overflow
	}
	if d := retryBase << (attempts - 1); d < retryCap {
		return d
	}
	return retryCap
}

// retryLater puts a failed download back into the queue behind a backoff and
// reports whether it did. It declines once the attempts run out, leaving the
// caller to end the download the ordinary way.
//
// It deliberately does not go through setStatus: that clears error and
// error_code, and a row waiting for its next attempt has to keep saying what
// went wrong - a countdown without a reason is just an unexplained pause.
func (m *Manager) retryLater(id int64, cause error, code string) bool {
	d, err := m.get(id)
	if err != nil || d.Attempts >= retryLimit {
		return false
	}
	attempts := d.Attempts + 1
	wait := backoffFor(attempts)
	retryAt := time.Now().Add(wait).Unix()
	m.execRetry("retryLater", `UPDATE downloads SET status = 'queued', attempts = ?, retry_at = ?,
		error = ?, error_code = ?, updated_at = datetime('now') WHERE id = ?`,
		attempts, retryAt, cause.Error(), code, id)
	slog.Info("download retry scheduled", "id", id, "attempt", attempts, "of", retryLimit, "in", wait, "err", cause)
	d.Status, d.Attempts, d.RetryAt, d.Error, d.ErrorCode = "queued", attempts, retryAt, cause.Error(), code
	m.publish(d)
	return true
}

func (m *Manager) setStatus(id int64, status, errMsg, errCode string) {
	m.execRetry("setStatus", `UPDATE downloads SET status = ?, error = ?, error_code = ?, updated_at = datetime('now') WHERE id = ?`, status, errMsg, errCode, id)
	if d, err := m.get(id); err == nil {
		m.publish(d)
		if m.OnFinished != nil && (status == "done" || status == "error") {
			// counted in wg so Shutdown waits for it (it moves files and
			// writes the database). Only the worker goroutine sets these
			// statuses, and it holds a count, so this Add never races a Wait
			// at zero
			m.wg.Add(1)
			go func() {
				defer m.wg.Done()
				m.OnFinished(d)
			}()
		}
	}
}

func (m *Manager) setStatusOwned(userID, id int64, status string, from []string) error {
	// attempts/retry_at reset with the status: a user acting on a row means
	// "now, and start counting fresh". Without it a hand-pressed Retry would
	// sit behind the backoff it was pressed to skip. Pause and cancel clear
	// them too - the count is meaningless for a row nobody is retrying.
	q := `UPDATE downloads SET status = ?, error = '', error_code = '', attempts = 0, retry_at = 0, updated_at = datetime('now')
		WHERE id = ? AND user_id = ? AND status IN (`
	args := []any{status, id, userID}
	for i, f := range from {
		if i > 0 {
			q += ","
		}
		q += "?"
		args = append(args, f)
	}
	q += ")"
	if status == "queued" {
		// back into the queue only while no other row for the same file is
		// on its way: two of them would append into one .part. One statement,
		// so a concurrent enqueue or retry cannot slip in between
		q += ` AND NOT EXISTS (SELECT 1 FROM downloads o WHERE o.id <> ?
			AND o.local_path = (SELECT local_path FROM downloads WHERE id = ?)
			AND o.status IN ('queued','running','paused'))`
		args = append(args, id, id)
	}
	res, err := m.DB.Exec(q, args...)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		if status == "queued" {
			// tell a busy target apart from a row that is not there (or not
			// in a state this may leave)
			var busy bool
			if err := m.DB.QueryRow(`SELECT EXISTS (SELECT 1 FROM downloads d JOIN downloads o
				ON o.local_path = d.local_path AND o.id <> d.id AND o.status IN ('queued','running','paused')
				WHERE d.id = ? AND d.user_id = ? AND d.status IN ('paused','error','canceled'))`, id, userID).Scan(&busy); err != nil {
				return err
			}
			if busy {
				return ErrTargetBusy
			}
		}
		return ErrNotFound
	}
	if d, err := m.get(id); err == nil {
		m.publish(d)
	}
	return nil
}

// ── SSE ─────────────────────────────────────────────────────

func (m *Manager) Subscribe() (<-chan string, func()) {
	ch := make(chan string, 64)
	m.mu.Lock()
	m.subs[ch] = struct{}{}
	m.mu.Unlock()
	return ch, func() {
		m.mu.Lock()
		delete(m.subs, ch)
		m.mu.Unlock()
	}
}

func (m *Manager) publish(d *Download) {
	payload, err := json.Marshal(d)
	if err != nil {
		return
	}
	msg := string(payload)
	final := d.Status == "done" || d.Status == "error" || d.Status == "canceled"
	m.mu.Lock()
	for ch := range m.subs {
		select {
		case ch <- msg:
		default: // slow subscriber: drop rather than block transfers
			if !final {
				continue
			}
			// a download's end is not followed by anything that would correct
			// it: make room by dropping the oldest event. Only publish sends,
			// under mu, so the slot freed here stays free for this send.
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- msg:
			default:
			}
		}
	}
	m.mu.Unlock()
}
