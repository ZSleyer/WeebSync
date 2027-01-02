package api

import (
	"bytes"
	"context"
	"crypto/x509"
	"database/sql"
	"errors"
	"net/http"
	"net/textproto"
	"strconv"
	"strings"
	"time"

	"github.com/ch4d1/weebsync/internal/auth"
	"github.com/ch4d1/weebsync/internal/db"
	"github.com/ch4d1/weebsync/internal/remote"
	"github.com/ch4d1/weebsync/internal/remote/pool"
	"github.com/ch4d1/weebsync/internal/secret"
)

type serverInfo struct {
	ID             int64  `json:"id"`
	Name           string `json:"name"`
	Protocol       string `json:"protocol" enums:"sftp,ftps,ftp"` // ftp: legacy rows only, no longer accepted as input
	Host           string `json:"host"`
	Port           int    `json:"port"`
	Username       string `json:"username"`
	RootPath       string `json:"rootPath"`
	MaxConnections int    `json:"maxConnections"`
	Icon           string `json:"icon"`  // one of serverIcons, empty = the name stands alone
	Color          string `json:"color"` // one of serverColors, empty = picked from the id
	// HostKey is the fingerprint of the pinned SSH host key, or of the FTPS
	// certificate the user accepted although it does not verify; empty while
	// there is none
	HostKey string `json:"hostKey,omitempty" example:"ssh-ed25519 SHA256:..."`
}

// serverIcons is the picture a server may show in the files page's source
// switch; the frontend draws them and keeps the same list.
var serverIcons = map[string]bool{
	"": true, "server": true, "cloud": true, "hard-drive": true, "database": true, "globe": true,
	"satellite-dish": true, "box": true, "rocket": true, "tv": true, "film": true,
}

// serverColors is the tint a server's entries carry where several sources
// meet; the frontend maps the names to its palette and keeps the same list.
var serverColors = map[string]bool{
	"": true, "orange": true, "amber": true, "lime": true, "green": true, "teal": true,
	"cyan": true, "blue": true, "violet": true, "pink": true, "red": true,
}

type serverInput struct {
	Name           string `json:"name"`
	Protocol       string `json:"protocol" enums:"sftp,ftps"`
	Host           string `json:"host"`
	Port           int    `json:"port"`
	Username       string `json:"username"`
	Password       string `json:"password"` // empty on update = keep existing
	RootPath       string `json:"rootPath"`
	MaxConnections int    `json:"maxConnections"`
	Icon           string `json:"icon"`
	Color          string `json:"color"`
}

func (in *serverInput) valid() bool {
	// A name of only spaces shows up as a blank entry everywhere, so it
	// counts as missing; surrounding spaces are not part of the name.
	in.Name = strings.TrimSpace(in.Name)
	if !serverIcons[in.Icon] || !serverColors[in.Color] {
		return false
	}
	switch in.Protocol {
	case "sftp", "ftps":
	default:
		return false
	}
	if in.Port == 0 {
		if in.Protocol == "sftp" {
			in.Port = 22
		} else {
			in.Port = 21
		}
	}
	if in.RootPath == "" {
		in.RootPath = "/"
	}
	if in.MaxConnections < 1 {
		in.MaxConnections = 3
	}
	if in.MaxConnections > 10 {
		in.MaxConnections = 10
	}
	return in.Name != "" && in.Host != "" && in.Username != "" && in.Port > 0 && in.Port < 65536
}

// rejectPlainFTP answers a server config that asks for the retired plain FTP.
func rejectPlainFTP(w http.ResponseWriter, in *serverInput) bool {
	if in == nil || in.Protocol != "ftp" {
		return false
	}
	writeErr(w, http.StatusBadRequest, remote.ErrPlainFTP.Error())
	return true
}

// @Summary  List servers
// @Description Lists the authenticated user's configured remote servers.
// @Tags     Servers
// @Produce  json
// @Success  200 {array} serverInfo
// @Failure  401 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/servers [get]
func (s *Server) handleServersList(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	rows, err := s.DB.Query(`SELECT id, name, protocol, host, port, username, root_path, max_connections, icon, color, host_key
		FROM servers WHERE user_id = ? ORDER BY name`, u.ID)
	if err != nil {
		dbErr(w, err)
		return
	}
	defer rows.Close()
	list := []serverInfo{}
	for rows.Next() {
		var si serverInfo
		var key string
		if err := rows.Scan(&si.ID, &si.Name, &si.Protocol, &si.Host, &si.Port, &si.Username, &si.RootPath, &si.MaxConnections, &si.Icon, &si.Color, &key); err != nil {
			dbErr(w, err)
			return
		}
		if key != "" {
			si.HostKey, _ = remote.KeyLabel(key)
		}
		list = append(list, si)
	}
	if rows.Err() != nil {
		dbErr(w, rows.Err())
		return
	}
	writeJSON(w, http.StatusOK, list)
}

// @Summary  Create server
// @Description Creates a new remote server for the authenticated user.
// @Tags     Servers
// @Accept   json
// @Produce  json
// @Param    body body serverInput true "Server configuration"
// @Success  201 {object} serverInfo
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/servers [post]
func (s *Server) handleServerCreate(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	var in serverInput
	if !readJSON(w, r, &in) {
		return
	}
	if rejectPlainFTP(w, &in) {
		return
	}
	if !in.valid() || in.Password == "" {
		writeErr(w, http.StatusBadRequest, "name, protocol (sftp|ftps), host, username, password required")
		return
	}
	id, err := s.insertServer(u.ID, in)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, serverInfo{ID: id, Name: in.Name, Protocol: in.Protocol,
		Host: in.Host, Port: in.Port, Username: in.Username, RootPath: in.RootPath, MaxConnections: in.MaxConnections,
		Icon: in.Icon, Color: in.Color})
}

// insertServer stores a validated server for a user; shared by the create
// endpoint and the legacy config import.
func (s *Server) insertServer(userID int64, in serverInput) (int64, error) {
	enc, err := secret.Encrypt(in.Password)
	if err != nil {
		return 0, err
	}
	res, err := s.DB.Exec(`INSERT INTO servers (user_id, name, protocol, host, port, username, secret_enc, root_path, max_connections, icon, color)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		userID, in.Name, in.Protocol, in.Host, in.Port, in.Username, enc, in.RootPath, in.MaxConnections, in.Icon, in.Color)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// @Summary  Update server
// @Description Updates a remote server owned by the authenticated user. An empty password keeps the stored credentials.
// @Tags     Servers
// @Accept   json
// @Produce  json
// @Param    id   path int         true "Server ID"
// @Param    body body serverInput true "Server configuration"
// @Success  200 {object} OkResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/servers/{id} [put]
func (s *Server) handleServerUpdate(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	id := pathID(r)
	var in serverInput
	if !readJSON(w, r, &in) {
		return
	}
	if rejectPlainFTP(w, &in) {
		return
	}
	if !in.valid() {
		writeErr(w, http.StatusBadRequest, "invalid server config")
		return
	}
	var res sql.Result
	if in.Password != "" {
		enc, err := secret.Encrypt(in.Password)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		// credentials changed: reset the learned host key too
		res, err = s.DB.Exec(`UPDATE servers SET name=?, protocol=?, host=?, port=?, username=?, secret_enc=?, root_path=?, max_connections=?, icon=?, color=?, host_key=''
			WHERE id=? AND user_id=?`, in.Name, in.Protocol, in.Host, in.Port, in.Username, enc, in.RootPath, in.MaxConnections, in.Icon, in.Color, id, u.ID)
		if err != nil {
			dbErr(w, err)
			return
		}
	} else {
		// an SSH key and a certificate pin say nothing about each other: a
		// changed protocol starts over
		var err error
		res, err = s.DB.Exec(`UPDATE servers SET name=?, protocol=?, host=?, port=?, username=?, root_path=?, max_connections=?, icon=?, color=?,
			host_key=CASE WHEN protocol=? THEN host_key ELSE '' END
			WHERE id=? AND user_id=?`, in.Name, in.Protocol, in.Host, in.Port, in.Username, in.RootPath, in.MaxConnections, in.Icon, in.Color, in.Protocol, id, u.ID)
		if err != nil {
			dbErr(w, err)
			return
		}
	}
	// no row updated = not this user's server: don't leak the id or evict its pool
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusNotFound, "server not found")
		return
	}
	// creds/host/limit may have changed: drop any pooled connections
	s.Conns.Evict(id)
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// MigrateFTPSInput is the choice a legacy plain-FTP server is moved to FTPS with.
type MigrateFTPSInput struct {
	// Port is the FTPS port: 21 for explicit TLS (AUTH TLS), 990 for implicit
	// TLS. Zero keeps the stored port.
	Port int `json:"port"`
	// Force saves the switch without the connection test passing.
	Force bool `json:"force"`
}

// MigrateFTPSError is the answer (502) when the FTPS test failed, so the UI
// can say why in words.
type MigrateFTPSError struct {
	Error string `json:"error"`
	// Code names the cause: cert_untrusted, tls_unsupported, auth_failed or
	// connect_failed.
	Code string `json:"code" enums:"cert_untrusted,tls_unsupported,auth_failed,connect_failed" example:"cert_untrusted"`
}

// ftpsFailCode sorts a failed FTPS dial into a cause the UI has words for.
func ftpsFailCode(err error) string {
	var unknown x509.UnknownAuthorityError
	var invalid x509.CertificateInvalidError
	var host x509.HostnameError
	var perr *textproto.Error
	switch {
	case errors.Is(err, remote.ErrAuthRejected):
		return "auth_failed"
	case errors.As(err, &unknown), errors.As(err, &invalid), errors.As(err, &host):
		return "cert_untrusted"
	case errors.As(err, &perr) && perr.Code != 530, strings.Contains(err.Error(), "tls: "):
		// AUTH TLS, PBSZ or PROT refused, or no TLS on the other end
		return "tls_unsupported"
	}
	return "connect_failed"
}

// @Summary  Move a plain-FTP server to FTPS
// @Description Switches a legacy server stored with the retired protocol "ftp" to FTPS, keeping its stored password. The FTPS connection is tested first with the new settings and the switch is only saved when it works; with force it is saved regardless.
// @Tags     Servers
// @Accept   json
// @Produce  json
// @Param    id   path int               true "Server ID"
// @Param    body body MigrateFTPSInput  true "FTPS port and force flag"
// @Success  200 {object} OkResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Failure  502 {object} MigrateFTPSError
// @Security CookieAuth
// @Router   /api/servers/{id}/migrate-ftps [post]
func (s *Server) handleServerMigrateFTPS(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	id := pathID(r)
	var in MigrateFTPSInput
	if !readJSON(w, r, &in) {
		return
	}
	if in.Port < 0 || in.Port > 65535 {
		writeErr(w, http.StatusBadRequest, "invalid port")
		return
	}
	var cfg remote.Config
	var enc []byte
	var rootPath string
	err := s.DB.QueryRow(`SELECT protocol, host, port, username, secret_enc, root_path, max_connections
		FROM servers WHERE id = ? AND user_id = ?`, id, u.ID).
		Scan(&cfg.Protocol, &cfg.Host, &cfg.Port, &cfg.Username, &enc, &rootPath, &cfg.MaxConns)
	if errors.Is(err, sql.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "server not found")
		return
	}
	if err != nil {
		dbErr(w, err)
		return
	}
	if cfg.Protocol != "ftp" {
		writeErr(w, http.StatusBadRequest, "server does not use plain FTP")
		return
	}
	if in.Port > 0 {
		cfg.Port = in.Port
	}
	cfg.Protocol = "ftps"
	if !in.Force {
		if s.testLimiter != nil {
			if ok, wait := s.testLimiter.take("user:" + strconv.FormatInt(u.ID, 10)); !ok {
				tooMany(w, wait)
				return
			}
		}
		if cfg.Password, err = secret.Decrypt(enc); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		client, err := remote.Dial(cfg)
		if err == nil {
			_, err = client.List(rootPath)
			client.Close()
		}
		if err != nil {
			writeJSON(w, http.StatusBadGateway, MigrateFTPSError{Error: err.Error(), Code: ftpsFailCode(err)})
			return
		}
	}
	if _, err := s.DB.Exec(`UPDATE servers SET protocol = 'ftps', port = ? WHERE id = ? AND user_id = ? AND protocol = 'ftp'`,
		cfg.Port, id, u.ID); err != nil {
		dbErr(w, err)
		return
	}
	s.Conns.Evict(id)
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// @Summary  Delete server
// @Description Deletes a remote server owned by the authenticated user.
// @Tags     Servers
// @Produce  json
// @Param    id path int true "Server ID"
// @Success  200 {object} OkResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/servers/{id} [delete]
func (s *Server) handleServerDelete(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	id := pathID(r)
	var found bool
	// one transaction: a failure halfway left the catalog rows of a server
	// that no longer exists, and answered "ok"
	err := db.Tx(s.DB, func(tx *sql.Tx) error {
		res, err := tx.Exec(`DELETE FROM servers WHERE id = ? AND user_id = ?`, id, u.ID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil
		}
		found = true
		// catalog rows carry no foreign key any more (source id 0 is the local
		// filesystem, which has no server row), so clean them up here.
		// Provider ids are knowledge about the world, not about this server:
		// which TVDB id a show has does not change because a server was
		// removed. They used to be deleted whenever no match referenced them,
		// which also wiped every id Plex had contributed - those have no match
		// row by definition - and threw away a cross-provider bridge that takes
		// a full sweep to rebuild. What does go is a series left without any
		// provider at all.
		for _, q := range []string{
			`DELETE FROM catalog_matches WHERE server_id = ?`,
			`DELETE FROM catalog_scopes WHERE server_id = ?`,
			`DELETE FROM catalog_scope_rules WHERE server_id = ?`,
			`DELETE FROM catalog_variants WHERE server_id = ?`,
		} {
			if _, err := tx.Exec(q, id); err != nil {
				return err
			}
		}
		_, err = tx.Exec(`DELETE FROM series WHERE id NOT IN (SELECT series_id FROM series_provider)`)
		return err
	})
	if err != nil {
		dbErr(w, err)
		return
	}
	if !found {
		writeErr(w, http.StatusNotFound, "server not found")
		return
	}
	s.Conns.Evict(id)
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// CertInfo describes a certificate that does not verify, for the review.
type CertInfo struct {
	Subject    string    `json:"subject" example:"CN=example.com"`
	Issuer     string    `json:"issuer" example:"CN=example.com"`
	NotBefore  time.Time `json:"notBefore"`
	NotAfter   time.Time `json:"notAfter"`
	SelfSigned bool      `json:"selfSigned"`
	Expired    bool      `json:"expired"`
}

// HostKeyConflict is returned (409) by handleServerTest when the server's SSH
// host key is unknown or changed, or its FTPS certificate does not verify, so the UI can show both fingerprints and let
// the user explicitly accept or reject the offered key.
type HostKeyConflict struct {
	Error string `json:"error"`
	// Code is host_key_unknown (first contact) or host_key_mismatch for SSH,
	// cert_unknown or cert_mismatch (another one was accepted) for FTPS.
	Code string `json:"code" enums:"host_key_mismatch,host_key_unknown,cert_mismatch,cert_unknown" example:"host_key_mismatch"`
	// NewKey is the offered key (base64) or certificate pin; echo it back to /trust-hostkey on
	// accept so exactly the reviewed key gets pinned.
	NewKey         string `json:"newKey"`
	NewFingerprint string `json:"newFingerprint" example:"ssh-ed25519 SHA256:..."`
	// OldFingerprint is empty on first contact.
	OldFingerprint string `json:"oldFingerprint,omitempty"`
	// Cert is set with the cert_ codes only.
	Cert *CertInfo `json:"cert,omitempty"`
}

// handleServerTest dials the server and lists its root to validate the config.
// It never pins a host key itself - an untrusted key comes back as 409 with
// fingerprints, and only /trust-hostkey (explicit user accept) pins it.
// @Summary  Test server connection
// @Description Dials the server and lists its root path to validate the stored configuration. Never pins a host key; an unknown or changed SSH host key, or an FTPS certificate that does not verify, is reported as 409 with old/new fingerprints for explicit accept via /trust-hostkey.
// @Tags     Servers
// @Produce  json
// @Param    id path int true "Server ID"
// @Success  200 {object} OkResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  409 {object} HostKeyConflict "SSH host key or FTPS certificate not trusted"
// @Failure  500 {object} ErrorResponse
// @Failure  502 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/servers/{id}/test [post]
func (s *Server) handleServerTest(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	id := pathID(r)
	if s.testLimiter != nil {
		if ok, wait := s.testLimiter.take("user:" + strconv.FormatInt(u.ID, 10)); !ok {
			tooMany(w, wait)
			return
		}
	}
	// a test is the user asking again: let it through a tripped auth breaker -
	// but only the owner, or anyone could reopen it on another user's server
	var owned int
	if err := s.DB.QueryRow(`SELECT COUNT(*) FROM servers WHERE id = ? AND user_id = ?`, id, u.ID).Scan(&owned); err != nil {
		dbErr(w, err)
		return
	}
	if owned == 0 {
		writeErr(w, http.StatusNotFound, errNotFound.Error())
		return
	}
	s.Conns.ResetAuth(id)
	client, rootPath, err := s.DialServer(u.ID, id)
	if err != nil {
		writeDialErr(w, err)
		return
	}
	defer client.Close()
	if _, err := client.List(rootPath); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// writeDialErr reports a DialServer failure. A host key or certificate that is
// not trusted yet, or one that changed, goes out as 409 with the fingerprints, so the page
// that ran into it can offer the review right there - the connection test in
// the settings was the only place that did, and a listing that just said
// "not trusted yet" sent the user looking for it. Unknown server 404, the
// rest 502.
func writeDialErr(w http.ResponseWriter, err error) {
	var hk *remote.HostKeyError
	if errors.As(err, &hk) {
		c := HostKeyConflict{Error: err.Error(), NewKey: hk.Offered}
		kind := "host_key"
		if hk.Cert != nil {
			kind = "cert"
			c.Error = hk.Error()
			c.Cert = &CertInfo{Subject: hk.Cert.Subject.String(), Issuer: hk.Cert.Issuer.String(),
				NotBefore: hk.Cert.NotBefore, NotAfter: hk.Cert.NotAfter,
				SelfSigned: bytes.Equal(hk.Cert.RawSubject, hk.Cert.RawIssuer),
				Expired:    time.Now().After(hk.Cert.NotAfter)}
		}
		c.NewFingerprint, _ = remote.KeyLabel(hk.Offered)
		if hk.Stored == "" {
			c.Code = kind + "_unknown"
		} else {
			c.Code = kind + "_mismatch"
			c.OldFingerprint, _ = remote.KeyLabel(hk.Stored)
		}
		writeJSON(w, http.StatusConflict, c)
		return
	}
	status := http.StatusBadGateway
	if errors.Is(err, errNotFound) {
		status = http.StatusNotFound
	}
	writeErr(w, status, err.Error())
}

// TrustHostKeyInput carries the host key the user reviewed and accepted.
type TrustHostKeyInput struct {
	// Key is the host key or certificate pin from the failed test's newKey field.
	Key string `json:"key"`
}

// handleServerTrustHostKey pins the exact host key whose fingerprint the user
// reviewed and accepted. Pinning the reviewed key (instead of clearing for a
// TOFU re-learn) means a key that changes again between review and accept
// fails the next connect instead of being trusted silently.
// @Summary  Trust host key
// @Description Pins the SSH host key, or the FTPS certificate that does not verify, the user explicitly accepted after reviewing its fingerprint.
// @Tags     Servers
// @Accept   json
// @Produce  json
// @Param    id path int true "Server ID"
// @Param    body body TrustHostKeyInput true "Accepted host key"
// @Success  200 {object} OkResponse
// @Failure  400 {object} ErrorResponse
// @Failure  401 {object} ErrorResponse
// @Failure  404 {object} ErrorResponse
// @Failure  500 {object} ErrorResponse
// @Security CookieAuth
// @Router   /api/servers/{id}/trust-hostkey [post]
func (s *Server) handleServerTrustHostKey(w http.ResponseWriter, r *http.Request) {
	u := auth.UserFrom(r.Context())
	id := pathID(r)
	var in TrustHostKeyInput
	if !readJSON(w, r, &in) {
		return
	}
	if _, err := remote.KeyLabel(in.Key); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := s.DB.Exec(`UPDATE servers SET host_key = ? WHERE id = ? AND user_id = ?`, in.Key, id, u.ID)
	if err != nil {
		dbErr(w, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusNotFound, "server not found")
		return
	}
	// connections dialed under the old key may still be pooled
	s.Conns.Evict(id)
	writeJSON(w, http.StatusOK, OkResponse{Status: "ok"})
}

// DialServer leases a high-priority connection (downloads, browser, catalog,
// watch checks) for a user's server. The Client's Close returns it to the pool.
// A bounded wait keeps a request from hanging forever when the per-server
// connection limit is saturated.
func (s *Server) DialServer(userID, serverID int64) (remote.Client, string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	return s.dialServer(ctx, userID, serverID, pool.PriHigh)
}

// dialServer loads the server config and leases a connection at the given
// priority. Low priority (the index crawler) waits while downloads need the
// capacity; the ctx cancels a wait when the caller is done.
func (s *Server) dialServer(ctx context.Context, userID, serverID int64, prio pool.Prio) (remote.Client, string, error) {
	var cfg remote.Config
	var enc []byte
	var rootPath string
	err := s.DB.QueryRow(`SELECT protocol, host, port, username, secret_enc, root_path, host_key, max_connections
		FROM servers WHERE id = ? AND user_id = ?`, serverID, userID).
		Scan(&cfg.Protocol, &cfg.Host, &cfg.Port, &cfg.Username, &enc, &rootPath, &cfg.HostKey, &cfg.MaxConns)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "", errNotFound
	}
	if err != nil {
		return nil, "", err
	}
	cfg.Password, err = secret.Decrypt(enc)
	if err != nil {
		return nil, "", err
	}
	client, err := s.Conns.Lease(ctx, serverID, cfg, prio)
	if err != nil {
		return nil, "", err
	}
	return client, rootPath, nil
}
