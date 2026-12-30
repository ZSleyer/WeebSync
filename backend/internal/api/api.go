// Package api wires all HTTP handlers.
package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ch4d1/weebsync/internal/ai"
	"github.com/ch4d1/weebsync/internal/anilist"
	"github.com/ch4d1/weebsync/internal/animeschedule"
	"github.com/ch4d1/weebsync/internal/auth"
	"github.com/ch4d1/weebsync/internal/crunchyroll"
	"github.com/ch4d1/weebsync/internal/geoip"
	"github.com/ch4d1/weebsync/internal/logbus"
	"github.com/ch4d1/weebsync/internal/mailer"
	"github.com/ch4d1/weebsync/internal/push"
	"github.com/ch4d1/weebsync/internal/remote/pool"
	"github.com/ch4d1/weebsync/internal/tmdb"
	"github.com/ch4d1/weebsync/internal/transfer"
	"github.com/ch4d1/weebsync/internal/tvdb"
)

type Server struct {
	DB   *sql.DB
	OIDC *auth.Manager
	// DownloadRoot is the primary local root (default download dir).
	DownloadRoot string
	// LocalRoots is the allowlist of local roots a target may live under
	// (arbitrary media mounts); empty falls back to [DownloadRoot].
	LocalRoots []string
	Transfers  *transfer.Manager
	Anilist    *anilist.Client
	Tmdb       *tmdb.Client
	Tvdb       *tvdb.Client // aired-order season mapping for endless series
	// Crunchyroll reads when a dub episode went live, for the calendar's dub
	// slots; nil = never asked
	Crunchyroll *crunchyroll.Client
	// Animeschedule dates English dub episodes ahead of their release; nil or
	// without a token = not asked
	Animeschedule *animeschedule.Client
	AI            *ai.Client // optional assistant endpoint; nil or unconfigured = feature hidden
	Push          *push.Service
	Mail          *mailer.Service
	// Conns pools and caps SSH/FTP connections per server (multiplexes SFTP
	// channels; downloads take priority over the index crawler).
	Conns *pool.Pool
	// Logs is the app-wide log bus (ring buffer + SSE fan-out + runtime level
	// switch) backing the admin live-log stream.
	Logs *logbus.Bus
	// DataDir is the data directory; the downloaded geolocation database
	// lives under it. Empty disables that feature.
	DataDir string

	// background AniList matching (see queueMatch in anilist.go):
	// dedup of in-flight jobs plus a queue drained in batches by one worker
	matchMu sync.Mutex
	// in-flight jobs by key. The value cancels that job's context, so an
	// admin can stop a pass that is running away with the machine; a queued
	// match job that owns no context stores a no-op.
	matchJobs map[string]context.CancelFunc
	matchCh   chan matchJob
	matchOnce sync.Once
	// bg counts the fire-and-forget goroutines handlers start (see spawn), so
	// Shutdown can wait for them
	bg atomic.Int64
	// lifetime is canceled when Shutdown begins (see lifetimeCtx): work a
	// handler fires off stops at its next check instead of running on
	lifeOnce   sync.Once
	life       context.Context
	lifeCancel context.CancelFunc

	// the DB-IP city database behind the session locations (geoip_job.go);
	// geoipBase and geoipClient are swapped by tests
	geoip       atomic.Pointer[geoip.Reader]
	geoipBase   string
	geoipClient *http.Client

	// the player: loopback for remote sources, transcode sessions (play.go)
	playLoop playLoop
	hls      hlsSessions
	media    mediaJobs
	fonts    fontIndex
	webFonts webFontList

	// folders that look like title collections, per server (collection_hints.go)
	collCache collectionCache

	// unpacked comics and EPUBs the reader serves pieces of (reader.go)
	books bookShelf

	// the media server's guid and title indexes, built once for all callers
	// (plex_idxcache.go)
	plexGuids  plexIndexCache[map[string]plexGuid]
	plexTitles plexIndexCache[map[string]string]

	// the files of local folders between walks, kept current by inotify (local_files.go)
	localCache localCache

	// follow-ups the user typed while an assistant answer streams, taken up
	// by the running loop between its rounds (see aiSteer in ai.go)
	aiSteerMu sync.Mutex
	aiSteers  map[int64]*aiSteer

	// serialises series bundling so concurrent matchers do not create two
	// series rows for the same fold key (see linkSeries)
	seriesMu sync.Mutex

	// remote folders a suggestion build held back for want of a measured
	// language, so LangProbeLoop can open those before the rest of the
	// catalogue (see wantProbe)
	probeWantMu sync.Mutex
	probeWant   map[wantedProbe]bool

	// per-IP brute-force limiter on the auth endpoints; admin-inspectable
	authLimiter *ipLimiter
	// sign-in attempts per account (see accountTake), admin-inspectable too
	accountLimiter *ipLimiter
	// the cross-site request guard (see CrossOrigin), swapped whole on every
	// settings save so a trusted origin can also go away
	crossOrigin atomic.Pointer[http.CrossOriginProtection]
	// connection tests per user: each one dials a host the user names, and
	// their different failures would otherwise map a network
	testLimiter *ipLimiter
	// replaces the security notice's mail send in tests
	securityMail func(to, subject, text, html string) error
	// replaces the new-device notice's web push in tests
	securityPush func(userID int64, n push.Notification)
	// at most one new-device notice per user in a while (see signInAlert)
	loginNoticeLimiter *ipLimiter
	// the first-run setup token (see setup_token.go)
	setupMu    sync.Mutex
	setupToken string
	// the passkey challenge: the login page asks for one on every visit, so it
	// gets a budget of its own instead of eating the password attempts
	challengeLimiter *ipLimiter
	// replies and likes on AniList, per user: a few a minute
	socialLimiter *ipLimiter
	// device pairing (devices.go): starting one and polling for its token
	// per address, approving per address and per account; the account one
	// has no trusted-network exemption, it is what bounds code guessing
	pairLimiter        *ipLimiter
	deviceTokenLimiter *ipLimiter
	approveIPLimiter   *ipLimiter
	approveUserLimiter *ipLimiter

	// pending download-notification digests: "userID|category" → items, plus
	// the flush timer each key is waiting on (restarted on every new item)
	digestMu    sync.Mutex
	digest      map[string][]digestItem
	digestTimer map[string]*time.Timer
	// replaces the digest's push and mail send in tests
	digestSend func(userID int64, category string, items []digestItem)

	// new-series finds per user, waiting for their summary (newseries_digest.go)
	newSeriesMu sync.Mutex
	newSeries   map[int64]*newSeriesBatch

	// per-folder disk stats for the local catalog, short-lived so a page of
	// cards costs one walk per folder and not one per poll
	statMu    sync.Mutex
	statCache map[string]statEntry

	// media-server kind → when its machine id last failed, so a dead server
	// costs one timeout per plexMachineRetry and not one per link on a page
	machineFailed sync.Map

	// cache key → when its refresh last failed, so a provider that is down
	// is asked once per refetchRetry and not on every read of the entry
	refetchFailed sync.Map
}

// adminOnly guards admin-only endpoints (settings mutations, user management).
func adminOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u := auth.UserFrom(r.Context()); u == nil || !u.IsAdmin {
			writeErr(w, http.StatusForbidden, "admin only")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) Register(mux *http.ServeMux) {
	authed := auth.Middleware(s.DB, true)

	// resolve the client IP and the cookie's Secure flag from the stored
	// settings before the first request arrives; env still wins over them
	s.applyProxyConfig()
	s.hashLegacyVerifyTokens()
	s.ensureSetupToken()
	warnEnvSecretURLs()
	if s.OIDC != nil {
		s.OIDC.OnPending = s.notifyPendingUser
		s.OIDC.OnSignIn = func(w http.ResponseWriter, r *http.Request, userID int64) {
			s.signInAlert(w, r, userID, signInSSO)
		}
	}

	// auth - login/register are rate-limited per IP against brute-force;
	// admin-configured trusted networks bypass the limit
	if s.authLimiter == nil {
		s.authLimiter = newIPLimiter(5, 5, s.ipTrusted)
	}
	// ten tries, then one every five minutes: under 300 a day against one
	// account, however many addresses they come from (NIST 800-63B-4 3.2.2)
	if s.accountLimiter == nil {
		s.accountLimiter = newIPLimiter(0.2, 10, nil)
		// typed addresses, most of them one-offs: swept early
		s.accountLimiter.sweepAt = 1000
	}
	// a challenge guesses nothing; the cap only keeps the ceremony store small
	if s.challengeLimiter == nil {
		s.challengeLimiter = newIPLimiter(60, 30, s.ipTrusted)
	}
	if s.socialLimiter == nil {
		s.socialLimiter = newIPLimiter(12, 6, nil)
	}
	// one notice per ten minutes per user; in memory, so a restart hands
	// out one more, which is the ceiling that matters
	if s.loginNoticeLimiter == nil {
		s.loginNoticeLimiter = newIPLimiter(0.1, 1, nil) // per minute
	}
	if s.testLimiter == nil {
		s.testLimiter = newIPLimiter(10, 5, nil)
	}
	mux.HandleFunc("POST /api/auth/register", s.authLimiter.limit(s.handleRegister))
	mux.HandleFunc("POST /api/auth/login", s.authLimiter.limit(s.handleLogin))
	mux.HandleFunc("POST /api/auth/login/totp", s.authLimiter.limit(s.handleLoginTotp))
	mux.HandleFunc("POST /api/auth/logout", s.handleLogout)
	mux.HandleFunc("POST /api/auth/forgot", s.authLimiter.limit(s.handlePasswordForgot))
	mux.HandleFunc("POST /api/auth/reset", s.authLimiter.limit(s.handlePasswordReset))
	// per-user TOTP enrollment (any authenticated user, not admin-only)
	mux.Handle("GET /api/auth/totp", authed(http.HandlerFunc(s.handleTotpStatus)))
	mux.Handle("POST /api/auth/totp/setup", authed(s.authLimiter.limit(s.handleTotpSetup)))
	mux.Handle("POST /api/auth/totp/confirm", authed(http.HandlerFunc(s.handleTotpConfirm)))
	mux.Handle("DELETE /api/auth/totp", authed(s.authLimiter.limit(s.handleTotpDisable)))
	// WebAuthn: passwordless passkey login + security-key second factor
	mux.Handle("POST /api/auth/webauthn/register/begin", authed(s.authLimiter.limit(s.handleWebAuthnRegisterBegin)))
	mux.Handle("POST /api/auth/webauthn/register/finish", authed(http.HandlerFunc(s.handleWebAuthnRegisterFinish)))
	mux.Handle("GET /api/auth/webauthn/credentials", authed(http.HandlerFunc(s.handleWebAuthnList)))
	mux.Handle("DELETE /api/auth/webauthn/credentials/{id}", authed(s.authLimiter.limit(s.handleWebAuthnDelete)))
	mux.HandleFunc("POST /api/auth/webauthn/login/begin", s.challengeLimiter.limit(s.handleWebAuthnLoginBegin))
	mux.HandleFunc("POST /api/auth/webauthn/login/finish", s.authLimiter.limit(s.handleWebAuthnLoginFinish))
	mux.HandleFunc("POST /api/auth/webauthn/2fa/begin", s.authLimiter.limit(s.handleWebAuthn2FABegin))
	mux.HandleFunc("POST /api/auth/webauthn/2fa/finish", s.authLimiter.limit(s.handleWebAuthn2FAFinish))
	mux.Handle("GET /api/auth/me", authed(http.HandlerFunc(s.handleMe)))
	// paired read-only devices (a TV launcher), RFC 8628 style; see devices.go
	if s.pairLimiter == nil {
		s.pairLimiter = newIPLimiter(6, 10, s.ipTrusted)
	}
	// a TV polls every 5 s; a household behind one address has a few
	if s.deviceTokenLimiter == nil {
		s.deviceTokenLimiter = newIPLimiter(60, 30, s.ipTrusted)
	}
	if s.approveIPLimiter == nil {
		s.approveIPLimiter = newIPLimiter(5, 10, s.ipTrusted)
	}
	// five tries, then one every two minutes: about ten in a code's ten
	// minutes, against 20^8 codes
	if s.approveUserLimiter == nil {
		s.approveUserLimiter = newIPLimiter(0.5, 5, nil)
	}
	mux.HandleFunc("POST /api/devices/pair", s.pairLimiter.limit(s.handleDevicePair))
	mux.HandleFunc("POST /api/devices/token", s.deviceTokenLimiter.limit(s.handleDeviceToken))
	mux.Handle("POST /api/devices/approve", authed(s.approveIPLimiter.limit(s.handleDeviceApprove)))
	mux.Handle("POST /api/devices/deny", authed(s.approveIPLimiter.limit(s.handleDeviceDeny)))
	mux.Handle("GET /api/devices", authed(http.HandlerFunc(s.handleDevicesList)))
	mux.Handle("DELETE /api/devices/{id}", authed(http.HandlerFunc(s.handleDeviceDelete)))
	// read by paired devices with their token, and by nothing else
	mux.Handle("GET /api/tv/calendar", s.tvAuth(s.handleTVCalendar))
	mux.Handle("GET /api/tv/recent", s.tvAuth(s.handleTVRecent))
	mux.Handle("GET /api/tv/trending", s.tvAuth(s.handleTVTrending))
	mux.Handle("GET /api/auth/sessions", authed(http.HandlerFunc(s.handleSessionsList)))
	mux.Handle("DELETE /api/auth/sessions/others", authed(http.HandlerFunc(s.handleSessionsEndOthers)))
	mux.Handle("DELETE /api/auth/sessions/{id}", authed(http.HandlerFunc(s.handleSessionDelete)))
	mux.Handle("PUT /api/auth/password", authed(s.authLimiter.limit(s.handlePasswordChange)))
	mux.HandleFunc("GET /api/auth/config", s.handleAuthConfig)
	mux.HandleFunc("POST /api/auth/setup/oidc", s.authLimiter.limit(s.handleSetupOIDC))
	mux.HandleFunc("POST /api/auth/setup/oidc-start", s.authLimiter.limit(s.handleSetupOIDCStart))
	// optional session: guarded inside (open during first-run, admin afterwards)
	mux.Handle("POST /api/auth/oidc/discover", auth.Middleware(s.DB, false)(http.HandlerFunc(s.handleOIDCDiscover)))
	mux.HandleFunc("GET /api/auth/oidc/login", s.OIDC.LoginHandler)
	mux.HandleFunc("GET /api/auth/oidc/callback", s.OIDC.CallbackHandler)
	// called by the identity provider, not by a browser: no session, no CSRF
	// token, and the logout token's signature is what authenticates it
	mux.HandleFunc("POST /api/auth/oidc/backchannel-logout", s.OIDC.BackchannelLogoutHandler)
	mux.HandleFunc("GET /api/auth/verify", s.handleVerifyEmail)
	mux.Handle("PUT /api/auth/locale", authed(http.HandlerFunc(s.handleLocalePut)))
	mux.Handle("GET /api/auth/email-prefs", authed(http.HandlerFunc(s.handleEmailPrefsGet)))
	mux.Handle("PUT /api/auth/email-prefs", authed(http.HandlerFunc(s.handleEmailPrefsPut)))
	mux.Handle("GET /api/auth/upgrade-dims", authed(http.HandlerFunc(s.handleUpgradeDimsGet)))
	mux.Handle("PUT /api/auth/upgrade-dims", authed(http.HandlerFunc(s.handleUpgradeDimsPut)))
	mux.Handle("GET /api/auth/watch-defaults", authed(http.HandlerFunc(s.handleWatchDefaultsGet)))
	mux.Handle("PUT /api/auth/watch-defaults", authed(http.HandlerFunc(s.handleWatchDefaultsPut)))
	mux.Handle("GET /api/auth/notify-prefs", authed(http.HandlerFunc(s.handleNotifyPrefsGet)))
	mux.Handle("PUT /api/auth/notify-prefs", authed(http.HandlerFunc(s.handleNotifyPrefsPut)))
	// one-time hints the user closed, remembered per account
	mux.Handle("GET /api/auth/tips", authed(http.HandlerFunc(s.handleTipsGet)))
	mux.Handle("POST /api/auth/tips/dismiss", authed(http.HandlerFunc(s.handleTipDismiss)))

	// servers
	mux.Handle("GET /api/servers", authed(http.HandlerFunc(s.handleServersList)))
	mux.Handle("POST /api/servers", authed(http.HandlerFunc(s.handleServerCreate)))
	mux.Handle("PUT /api/servers/{id}", authed(http.HandlerFunc(s.handleServerUpdate)))
	mux.Handle("DELETE /api/servers/{id}", authed(http.HandlerFunc(s.handleServerDelete)))
	mux.Handle("POST /api/servers/{id}/test", authed(http.HandlerFunc(s.handleServerTest)))
	mux.Handle("POST /api/servers/{id}/migrate-ftps", authed(http.HandlerFunc(s.handleServerMigrateFTPS)))
	mux.Handle("POST /api/servers/{id}/trust-hostkey", authed(http.HandlerFunc(s.handleServerTrustHostKey)))

	// browse
	mux.Handle("GET /api/browse/local", authed(http.HandlerFunc(s.handleBrowseLocal)))
	// mkdir is deliberately not adminOnly: every user needs "new folder" in
	// the download/watch target picker, and downloads and watches create the
	// same folders anyway. It only adds, never overwrites or removes anything.
	mux.Handle("POST /api/browse/local/mkdir", authed(http.HandlerFunc(s.handleMkdirLocal)))
	// renaming, moving and deleting existing files in the media roots is
	// admin-only; listing stays open to everyone
	mux.Handle("POST /api/browse/local/rename", authed(adminOnly(http.HandlerFunc(s.handleRenameLocal))))
	mux.Handle("DELETE /api/browse/local", authed(adminOnly(http.HandlerFunc(s.handleDeleteLocal))))
	mux.Handle("GET /api/servers/{id}/browse", authed(http.HandlerFunc(s.handleBrowseRemote)))
	// player: reading a file is as open as listing it
	mux.Handle("GET /api/play/stream", authed(http.HandlerFunc(s.handlePlayStream)))
	mux.Handle("GET /api/play/info", authed(http.HandlerFunc(s.handlePlayInfo)))
	mux.Handle("GET /api/play/sub", authed(http.HandlerFunc(s.handlePlaySub)))
	mux.Handle("GET /api/play/font", authed(http.HandlerFunc(s.handlePlayFont)))
	mux.Handle("GET /api/play/webfonts", authed(http.HandlerFunc(s.handlePlayWebFonts)))
	mux.Handle("GET /api/play/webfont", authed(http.HandlerFunc(s.handlePlayWebFont)))
	mux.Handle("GET /api/play/status", authed(http.HandlerFunc(s.handlePlayStatus)))
	mux.Handle("GET /api/play/hls/index.m3u8", authed(http.HandlerFunc(s.handlePlayHLSIndex)))
	mux.Handle("GET /api/play/hls/seg.ts", authed(http.HandlerFunc(s.handlePlayHLSSegment)))
	// reader: opening a book is as open as listing it; its pieces are served
	// under the token the open handed out (see reader.go)
	mux.Handle("GET /api/read/open", authed(http.HandlerFunc(s.handleReadOpen)))
	mux.Handle("GET /api/read/b/{token}/{entry...}", http.HandlerFunc(s.handleReadEntry))
	mux.Handle("GET /api/search", authed(http.HandlerFunc(s.handleSearch)))
	mux.Handle("GET /api/servers/{id}/search", authed(http.HandlerFunc(s.handleServerSearch)))
	mux.Handle("GET /api/servers/{id}/languages", authed(http.HandlerFunc(s.handleServerLanguages)))

	// downloads
	mux.Handle("GET /api/downloads", authed(http.HandlerFunc(s.handleDownloadsList)))
	mux.Handle("GET /api/downloads/speed", authed(http.HandlerFunc(s.handleSpeedHistory)))
	mux.Handle("GET /api/downloads/meta", authed(http.HandlerFunc(s.handleDownloadsMeta)))
	mux.Handle("GET /api/today/banners", authed(http.HandlerFunc(s.handleTodayBanners)))
	mux.Handle("GET /api/today/season", authed(http.HandlerFunc(s.handleTodaySeason)))
	mux.Handle("POST /api/downloads", authed(http.HandlerFunc(s.handleDownloadCreate)))
	mux.Handle("POST /api/downloads/cancel", authed(http.HandlerFunc(s.handleDownloadsCancel)))
	mux.Handle("POST /api/downloads/bulk", authed(http.HandlerFunc(s.handleDownloadsBulk)))
	mux.Handle("POST /api/downloads/reorder", authed(http.HandlerFunc(s.handleDownloadsReorder)))
	mux.Handle("POST /api/downloads/sync", authed(http.HandlerFunc(s.handleSyncOnce)))
	mux.Handle("PUT /api/downloads/ratelimit", authed(adminOnly(http.HandlerFunc(s.handleGlobalRateLimit))))
	mux.Handle("POST /api/downloads/{id}/pause", authed(s.downloadAction(s.Transfers.Pause)))
	mux.Handle("POST /api/downloads/{id}/resume", authed(s.downloadAction(s.Transfers.Resume)))
	mux.Handle("POST /api/downloads/{id}/cancel", authed(s.downloadAction(s.Transfers.Cancel)))
	mux.Handle("PUT /api/downloads/{id}/ratelimit", authed(http.HandlerFunc(s.handleDownloadRateLimit)))
	mux.Handle("DELETE /api/downloads/{id}", authed(http.HandlerFunc(s.handleDownloadDelete)))
	mux.Handle("GET /api/events", authed(http.HandlerFunc(s.handleEvents)))

	// user management (admin-only)
	mux.Handle("GET /api/users", authed(adminOnly(http.HandlerFunc(s.handleUsersList))))
	mux.Handle("POST /api/users", authed(adminOnly(http.HandlerFunc(s.handleUserCreate))))
	mux.Handle("PUT /api/users/{id}", authed(adminOnly(http.HandlerFunc(s.handleUserUpdate))))
	mux.Handle("DELETE /api/users/{id}", authed(adminOnly(http.HandlerFunc(s.handleUserDelete))))
	mux.Handle("PUT /api/users/{id}/password", authed(adminOnly(http.HandlerFunc(s.handleUserPassword))))
	mux.Handle("POST /api/users/{id}/approve", authed(adminOnly(http.HandlerFunc(s.handleUserApprove))))

	// one-shot migration from the original Node weebsync's config.json
	mux.Handle("POST /api/import/legacy", authed(http.HandlerFunc(s.handleLegacyImport)))

	// settings (mutations are admin-only)
	mux.Handle("GET /api/settings", authed(adminOnly(http.HandlerFunc(s.handleSettingsGet))))
	mux.Handle("PUT /api/settings", authed(adminOnly(http.HandlerFunc(s.handleSettingsPut))))
	mux.Handle("POST /api/settings/smtp/test", authed(adminOnly(http.HandlerFunc(s.handleSmtpTest))))

	// Sonarr/Radarr source: indexer + download client, key-gated, 404 while off
	mux.Handle("GET /api/settings/arr-key", authed(adminOnly(http.HandlerFunc(s.handleArrKeyGet))))
	mux.Handle("POST /api/settings/arr-key", authed(adminOnly(http.HandlerFunc(s.handleArrKeyCreate))))
	mux.Handle("DELETE /api/settings/arr-key", authed(adminOnly(http.HandlerFunc(s.handleArrKeyDelete))))
	mux.HandleFunc("GET /api/arr/newznab/api", s.arrGate(s.handleNewznab))
	mux.HandleFunc("/api/arr/sab/api", s.arrGate(s.handleSab))
	// SABnzbd's own endpoint: a client whose URL base is left empty (an
	// advanced setting in Prowlarr, easy to miss) asks /api?mode=..., which
	// otherwise got the frontend's index.html and read as "Unknown Version"
	mux.HandleFunc("/api", s.arrGate(s.handleSab))

	// build/version info + upstream update check (about page)
	mux.Handle("GET /api/version", authed(http.HandlerFunc(s.handleVersion)))
	mux.Handle("POST /api/version/update-check", authed(adminOnly(http.HandlerFunc(s.handleUpdateCheckToggle))))

	// interactive OpenAPI docs - dev builds only (never nightly/stable)
	if devDocsEnabled() {
		mux.Handle("GET /api/openapi.json", authed(http.HandlerFunc(s.handleOpenAPISpec)))
		mux.Handle("GET /api/docs/", authed(swaggerUIHandler()))
	}

	// machine API token (Home Assistant etc.); raw token is shown once
	mux.Handle("POST /api/settings/token", authed(adminOnly(http.HandlerFunc(s.handleTokenCreate))))
	mux.Handle("DELETE /api/settings/token", authed(adminOnly(http.HandlerFunc(s.handleTokenDelete))))

	// aggregate status: admin session or machine token
	statusH := http.HandlerFunc(s.handleStatus)
	mux.Handle("GET /api/status", s.bearerOr(authed(adminOnly(statusH)), statusH))

	// rate-limit admin: inspect and unblock throttled IPs
	mux.Handle("GET /api/auth/ratelimit", authed(adminOnly(http.HandlerFunc(s.handleRateLimitList))))
	mux.Handle("POST /api/auth/ratelimit/reset", authed(adminOnly(http.HandlerFunc(s.handleRateLimitReset))))

	// web push
	mux.Handle("GET /api/push/key", authed(s.pushOn(s.handlePushKey)))
	mux.Handle("POST /api/push/subscribe", authed(s.pushOn(s.handlePushSubscribe)))
	mux.Handle("DELETE /api/push/subscribe", authed(s.pushOn(s.handlePushUnsubscribe)))
	mux.Handle("POST /api/push/test", authed(s.pushOn(s.handlePushTest)))
	// the system fetches notification icons without cookies: signed instead
	mux.HandleFunc("GET /api/push/cover", s.handlePushCover)

	// watches (persistent auto-sync)
	mux.Handle("GET /api/watches", authed(http.HandlerFunc(s.handleWatchesList)))
	mux.Handle("POST /api/watches", authed(http.HandlerFunc(s.handleWatchCreate)))
	mux.Handle("PUT /api/watches/{id}", authed(http.HandlerFunc(s.handleWatchUpdate)))
	mux.Handle("DELETE /api/watches/{id}", authed(http.HandlerFunc(s.handleWatchDelete)))
	mux.Handle("GET /api/watches/{id}/explain", authed(http.HandlerFunc(s.handleWatchExplain)))
	checkH := http.HandlerFunc(s.handleWatchCheck)
	mux.Handle("POST /api/watches/{id}/check", s.bearerOr(authed(checkH), checkH))
	mux.Handle("POST /api/watches/{id}/plex-streams", authed(adminOnly(http.HandlerFunc(s.handleWatchPlexStreams))))
	mux.Handle("GET /api/watches/{id}/plex-show", authed(http.HandlerFunc(s.handleWatchPlexShow)))
	mux.Handle("PUT /api/watches/{id}/plex-show", authed(adminOnly(http.HandlerFunc(s.handleWatchPlexShowLink))))
	mux.Handle("GET /api/watches/{id}/episodes", authed(http.HandlerFunc(s.handleWatchEpisodes)))

	// anilist + catalog
	mux.Handle("GET /api/anilist/search", authed(http.HandlerFunc(s.handleAnilistSearch)))
	mux.Handle("GET /api/anilist/media/{id}", authed(http.HandlerFunc(s.handleAnilistMedia)))
	mux.Handle("GET /api/anilist/threads/{id}", authed(http.HandlerFunc(s.handleAnilistThread)))
	mux.Handle("POST /api/anilist/threads/{id}/comments", authed(http.HandlerFunc(s.handleAnilistReply)))
	mux.Handle("POST /api/anilist/likes", authed(http.HandlerFunc(s.handleAnilistLike)))
	mux.Handle("GET /api/media/reviews", authed(http.HandlerFunc(s.handleMediaReviews)))
	mux.Handle("GET /api/media/extras", authed(http.HandlerFunc(s.handleMediaExtras)))
	mux.Handle("GET /api/media/backdrop", authed(http.HandlerFunc(s.handleMediaBackdrop)))
	mux.Handle("GET /api/media/banner-focus", authed(http.HandlerFunc(s.handleBannerFocus)))
	mux.Handle("GET /api/plex/me", authed(adminOnly(http.HandlerFunc(s.handlePlexMe))))
	mux.Handle("GET /api/plex/sections", authed(adminOnly(http.HandlerFunc(s.handlePlexSections))))
	mux.Handle("GET /api/plex/suggestions", authed(http.HandlerFunc(s.handlePlexSuggestions)))

	mux.Handle("GET /api/servers/{id}/rename-profile", authed(http.HandlerFunc(s.handleRenameProfile)))
	mux.Handle("GET /api/servers/{id}/catalog", authed(http.HandlerFunc(s.handleCatalog)))
	mux.Handle("PUT /api/servers/{id}/catalog/match", authed(http.HandlerFunc(s.handleCatalogMatch)))
	mux.Handle("POST /api/servers/{id}/catalog/hint/dismiss", authed(http.HandlerFunc(s.handleCatalogHintDismiss)))
	mux.Handle("POST /api/servers/{id}/catalog/rematch", authed(http.HandlerFunc(s.handleCatalogRematch)))
	mux.Handle("GET /api/servers/{id}/catalog/explain", authed(http.HandlerFunc(s.handleCatalogExplain)))
	mux.Handle("POST /api/explain/name", authed(http.HandlerFunc(s.handleExplainName)))
	mux.Handle("GET /api/servers/{id}/catalog/scope", authed(http.HandlerFunc(s.handleCatalogScopeGet)))
	mux.Handle("PUT /api/servers/{id}/catalog/scope", authed(http.HandlerFunc(s.handleCatalogScope)))
	mux.Handle("GET /api/catalog/detected-marks", authed(http.HandlerFunc(s.handleDetectedMarks)))
	mux.Handle("POST /api/catalog/detected-marks/seen", authed(http.HandlerFunc(s.handleDetectedMarksSeen)))
	mux.Handle("GET /api/catalog/scope-rules", authed(http.HandlerFunc(s.handleScopeRules)))
	mux.Handle("DELETE /api/catalog/scope-rules/{id}", authed(http.HandlerFunc(s.handleScopeRuleDelete)))
	mux.Handle("GET /api/anilist/connect", authed(http.HandlerFunc(s.handleAnilistConnect)))
	mux.Handle("POST /api/anilist/token", authed(http.HandlerFunc(s.handleAnilistToken)))
	mux.Handle("GET /api/anilist/callback", authed(http.HandlerFunc(s.handleAnilistCallback)))
	mux.Handle("DELETE /api/anilist/connect", authed(http.HandlerFunc(s.handleAnilistDisconnect)))
	mux.Handle("GET /api/anilist/me", authed(http.HandlerFunc(s.handleAnilistMe)))
	mux.Handle("POST /api/anilist/progress", authed(http.HandlerFunc(s.handleAnilistProgress)))
	mux.Handle("PUT /api/anilist/permissions", authed(http.HandlerFunc(s.handleAnilistPermissions)))
	mux.Handle("GET /api/anilist/entry/{mediaId}", authed(http.HandlerFunc(s.handleAnilistEntry)))
	mux.Handle("PUT /api/anilist/entry/{mediaId}", authed(http.HandlerFunc(s.handleAnilistEntrySave)))
	mux.Handle("DELETE /api/anilist/entry/{mediaId}", authed(http.HandlerFunc(s.handleAnilistEntryDelete)))
	mux.Handle("GET /api/anilist/suggestions", authed(http.HandlerFunc(s.handleAnilistSuggestions)))
	mux.Handle("GET /api/tmdb/search", authed(http.HandlerFunc(s.handleTmdbSearch)))
	mux.Handle("GET /api/tmdb/media", authed(http.HandlerFunc(s.handleTmdbMedia)))
	mux.Handle("GET /api/tvdb/search", authed(http.HandlerFunc(s.handleTvdbSearch)))
	mux.Handle("GET /api/tvdb/media", authed(http.HandlerFunc(s.handleTvdbMedia)))
	mux.Handle("GET /api/tvdb/me", authed(http.HandlerFunc(s.handleTvdbMe)))
	mux.Handle("GET /api/animeschedule/me", authed(http.HandlerFunc(s.handleAnimescheduleMe)))
	mux.Handle("GET /api/tmdb/connect", authed(http.HandlerFunc(s.handleTmdbConnect)))
	mux.Handle("GET /api/tmdb/callback", authed(http.HandlerFunc(s.handleTmdbCallback)))
	mux.Handle("DELETE /api/tmdb/connect", authed(http.HandlerFunc(s.handleTmdbDisconnect)))
	mux.Handle("GET /api/tmdb/me", authed(http.HandlerFunc(s.handleTmdbMe)))
	mux.Handle("GET /api/tmdb/suggestions", authed(http.HandlerFunc(s.handleTmdbSuggestions)))
	mux.Handle("GET /api/suggestions", authed(http.HandlerFunc(s.handleSuggestions)))
	mux.Handle("GET /api/upgrades", authed(http.HandlerFunc(s.handleUpgrades)))
	// assistant: read-only tools over the user's data, proposals confirmed in the UI
	mux.Handle("GET /api/ai/status", authed(http.HandlerFunc(s.handleAiStatus)))
	mux.Handle("GET /api/ai/models", authed(http.HandlerFunc(s.handleAiModels)))
	mux.Handle("POST /api/ai/chat", authed(http.HandlerFunc(s.handleAiChat)))
	mux.Handle("POST /api/ai/steer", authed(http.HandlerFunc(s.handleAiSteer)))
	mux.Handle("GET /api/ai/chats", authed(http.HandlerFunc(s.handleAiChatsList)))
	mux.Handle("POST /api/ai/chats", authed(http.HandlerFunc(s.handleAiChatCreate)))
	mux.Handle("GET /api/ai/chats/{id}", authed(http.HandlerFunc(s.handleAiChatGet)))
	mux.Handle("PUT /api/ai/chats/{id}", authed(http.HandlerFunc(s.handleAiChatPut)))
	mux.Handle("DELETE /api/ai/chats/{id}", authed(http.HandlerFunc(s.handleAiChatDelete)))
	mux.Handle("POST /api/suggestions/dismiss", authed(http.HandlerFunc(s.handleDismiss)))
	mux.Handle("POST /api/suggestions/duplicates/trash", authed(adminOnly(http.HandlerFunc(s.handleDuplicateTrash))))
	mux.Handle("GET /api/trash", authed(http.HandlerFunc(s.handleTrashList)))
	mux.Handle("POST /api/trash/restore", authed(adminOnly(http.HandlerFunc(s.handleTrashRestore))))
	mux.Handle("DELETE /api/trash", authed(adminOnly(http.HandlerFunc(s.handleTrashDelete))))
	mux.Handle("DELETE /api/suggestions/dismiss", authed(http.HandlerFunc(s.handleDismissRestore)))
	mux.Handle("GET /api/suggestions/dismissed", authed(http.HandlerFunc(s.handleDismissedList)))
	mux.Handle("POST /api/plex/server/link/start", authed(adminOnly(http.HandlerFunc(s.handlePlexServerLinkStart))))
	mux.Handle("GET /api/plex/server/link/poll", authed(adminOnly(http.HandlerFunc(s.handlePlexServerLinkPoll))))
	mux.Handle("POST /api/plex/server/connect", authed(adminOnly(http.HandlerFunc(s.handlePlexServerConnect))))
	mux.Handle("POST /api/plex/link/start", authed(http.HandlerFunc(s.handlePlexLinkStart)))
	mux.Handle("GET /api/plex/link/poll", authed(http.HandlerFunc(s.handlePlexLinkPoll)))
	mux.Handle("GET /api/plex/account", authed(http.HandlerFunc(s.handlePlexAccount)))
	mux.Handle("DELETE /api/plex/account", authed(http.HandlerFunc(s.handlePlexAccountDisconnect)))
	mux.Handle("GET /api/plex/watchlist", authed(http.HandlerFunc(s.handlePlexWatchlist)))
	mux.Handle("POST /api/jellyfin/server/link/start", authed(adminOnly(http.HandlerFunc(s.handleJellyfinServerLinkStart))))
	mux.Handle("GET /api/jellyfin/server/link/poll", authed(adminOnly(http.HandlerFunc(s.handleJellyfinServerLinkPoll))))
	mux.Handle("POST /api/jellyfin/link/start", authed(http.HandlerFunc(s.handleJellyfinLinkStart)))
	mux.Handle("GET /api/jellyfin/link/poll", authed(http.HandlerFunc(s.handleJellyfinLinkPoll)))

	// rename
	mux.Handle("POST /api/rename/preview", authed(http.HandlerFunc(s.handleRenamePreview)))
	mux.Handle("POST /api/rename/apply", authed(adminOnly(http.HandlerFunc(s.handleRenameApply))))
	mux.Handle("POST /api/rename/names", authed(http.HandlerFunc(s.handleRenameNames)))

	// admin: background jobs and cache maintenance
	mux.Handle("GET /api/admin/jobs", authed(adminOnly(http.HandlerFunc(s.handleAdminJobs))))
	mux.Handle("GET /api/admin/security-check", authed(adminOnly(http.HandlerFunc(s.handleSecurityCheck))))
	mux.Handle("POST /api/admin/jobs/{name}/run", authed(adminOnly(http.HandlerFunc(s.handleAdminJobRun))))
	mux.Handle("POST /api/admin/jobs/{name}/stop", authed(adminOnly(http.HandlerFunc(s.handleAdminJobStop))))
	mux.Handle("POST /api/admin/jobs/pause", authed(adminOnly(http.HandlerFunc(s.handleAdminJobPause))))
	// the dashboard's activity hint: every signed-in user may see THAT work is
	// running, only an admin may pause or stop it
	mux.Handle("GET /api/jobs", authed(http.HandlerFunc(s.handleJobsStatus)))
	mux.Handle("GET /api/admin/hwaccel", authed(adminOnly(http.HandlerFunc(s.handleAdminHWAccel))))
	mux.Handle("POST /api/admin/hwaccel/probe", authed(adminOnly(http.HandlerFunc(s.handleAdminHWAccelProbe))))
	mux.Handle("GET /api/admin/data", authed(adminOnly(http.HandlerFunc(s.handleAdminData))))
	mux.Handle("POST /api/admin/data/reset", authed(adminOnly(http.HandlerFunc(s.handleAdminDataReset))))
	mux.Handle("DELETE /api/admin/data/{name}", authed(adminOnly(http.HandlerFunc(s.handleAdminDataDelete))))
	mux.Handle("DELETE /api/admin/index/{id}", authed(adminOnly(http.HandlerFunc(s.handleAdminIndexFlush))))
	// the cache scopes keep their key-level views; the scope-wide flush is
	// /api/admin/data/{name} now
	mux.Handle("GET /api/admin/cache/{scope}/entries", authed(adminOnly(http.HandlerFunc(s.handleAdminCacheEntries))))
	mux.Handle("DELETE /api/admin/cache/{scope}/entries", authed(adminOnly(http.HandlerFunc(s.handleAdminCacheEntryDelete))))
	mux.Handle("GET /api/admin/matches", authed(adminOnly(http.HandlerFunc(s.handleAdminMatches))))
	mux.Handle("DELETE /api/admin/matches", authed(adminOnly(http.HandlerFunc(s.handleAdminMatchDelete))))
	mux.Handle("PUT /api/admin/ttl", authed(adminOnly(http.HandlerFunc(s.handleAdminTTL))))
	mux.Handle("PUT /api/admin/index/{id}/config", authed(adminOnly(http.HandlerFunc(s.handleAdminIndexConfig))))
	mux.Handle("PUT /api/admin/loglevel", authed(adminOnly(http.HandlerFunc(s.handleAdminLogLevel))))
	mux.Handle("GET /api/admin/logs/stream", authed(adminOnly(http.HandlerFunc(s.handleAdminLogStream))))
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		slog.Error("writeJSON", "err", err)
	}
}

// ErrorResponse is the uniform error body written by writeErr.
type ErrorResponse struct {
	Error string `json:"error"`
}

// OkResponse is the uniform {"status":"ok"} acknowledgement.
type OkResponse struct {
	Status string `json:"status" example:"ok"`
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, ErrorResponse{Error: msg})
}

// dbErr writes the uniform response for internal database failures and logs
// the cause: the client only gets "db error", so the log is where it shows.
func dbErr(w http.ResponseWriter, err error) {
	slog.Error("db error", "err", err)
	writeErr(w, http.StatusInternalServerError, "db error")
}

// dbErrDetail names the step that failed, logs the driver's message and hands
// it to the caller. Admin-only routes use this: a bare "db error" left an
// operator with a failed maintenance run and nothing at all to act on, neither
// in the page nor in the log.
func dbErrDetail(w http.ResponseWriter, op string, err error) {
	op = logSafe(op)
	slog.Error("db "+op, "err", err)
	writeErr(w, http.StatusInternalServerError, op+": "+logSafe(err.Error()))
}

// pathID parses the {id} path segment. Invalid input yields 0, which no
// row ever matches, so handlers fall through to their "not found" path.
func pathID(r *http.Request) int64 {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	return id
}

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	return readJSONLimit(w, r, v, 1<<20)
}

// readJSONLimit is readJSON with the body cap the caller names.
func readJSONLimit(w http.ResponseWriter, r *http.Request, v any, limit int64) bool {
	// require a JSON content-type: HTML forms can only send text/plain or
	// form-urlencoded, so this blocks simple-form CSRF on state-changing routes
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		writeErr(w, http.StatusUnsupportedMediaType, "content-type must be application/json")
		return false
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit)).Decode(v); err != nil {
		// a body over the cap reads as a decode error too; say so, otherwise an
		// oversized upload looks like malformed json and the sender retries it
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeErr(w, http.StatusRequestEntityTooLarge, "request body too large")
			return false
		}
		writeErr(w, http.StatusBadRequest, "invalid json")
		return false
	}
	return true
}
