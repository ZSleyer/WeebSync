package remote

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/textproto"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ch4d1/weebsync/internal/netguard"
	"github.com/jlaffaye/ftp"
)

type ftpClient struct {
	conn *ftp.ServerConn
	nets *connSet // every connection this client dialed, for Abort
}

// connSet collects the network connections of one FTP client: the control
// connection and every data connection.
type connSet struct {
	mu    sync.Mutex
	conns []net.Conn
}

func (s *connSet) add(c net.Conn) {
	s.mu.Lock()
	s.conns = append(s.conns, c)
	s.mu.Unlock()
}

// Abort closes every connection the client dialed, which fails a transfer
// or command still waiting on the server at once.
func (c *ftpClient) Abort() {
	c.nets.mu.Lock()
	defer c.nets.mu.Unlock()
	for _, n := range c.nets.conns {
		n.Close()
	}
}

// implicitFTPSPort is the port on which FTPS starts TLS right after the TCP
// connect instead of negotiating it with AUTH TLS.
const implicitFTPSPort = 990

// certPinPrefix tells a certificate pin from an SSH host key, which shares the
// column and the review dialog.
const certPinPrefix = "x509-sha256:"

// certPin names one exact certificate by its SHA-256 fingerprint.
func certPin(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.Raw)
	return certPinPrefix + hex.EncodeToString(sum[:])
}

// certPinLabel writes a pin the way FTP clients and openssl show the
// fingerprint, so the two can be compared by eye.
func certPinLabel(digest string) (string, error) {
	sum, err := hex.DecodeString(digest)
	if err != nil || len(sum) != sha256.Size {
		return "", errors.New("invalid certificate fingerprint")
	}
	return "SHA256 " + strings.ReplaceAll(fmt.Sprintf("% x", sum), " ", ":"), nil
}

// ftpsTLSConfig checks certificate and host name against roots (nil = system
// roots). Only when the user accepted one certificate that fails this check is
// Go's own verification replaced, by one that lets through that exact
// certificate or any that verifies normally.
func ftpsTLSConfig(host, pin string, roots *x509.CertPool) *tls.Config {
	c := &tls.Config{ServerName: host, RootCAs: roots, MinVersion: tls.VersionTLS12, ClientSessionCache: tls.NewLRUClientSessionCache(16)}
	if pin == "" {
		return c
	}
	c.InsecureSkipVerify = true //nolint:gosec // G402: VerifyConnection below does the check
	// not VerifyPeerCertificate: that one is skipped on resumed sessions
	c.VerifyConnection = func(cs tls.ConnectionState) error {
		leaf := cs.PeerCertificates[0]
		if certPin(leaf) == pin {
			return nil
		}
		opts := x509.VerifyOptions{Roots: roots, DNSName: host, Intermediates: x509.NewCertPool()}
		for _, ic := range cs.PeerCertificates[1:] {
			opts.Intermediates.AddCert(ic)
		}
		if _, err := leaf.Verify(opts); err != nil {
			return &tls.CertificateVerificationError{UnverifiedCertificates: cs.PeerCertificates, Err: err}
		}
		return nil
	}
	return c
}

// reviewableCert turns a failed certificate check into the HostKeyError the
// user can review and accept; other errors pass through.
func reviewableCert(err error, host, pin string) error {
	var cv *tls.CertificateVerificationError
	if !errors.As(err, &cv) || len(cv.UnverifiedCertificates) == 0 {
		return err
	}
	leaf := cv.UnverifiedCertificates[0]
	// security-relevant: refused certificate, UI must prompt accept/reject
	slog.Warn("server certificate rejected", "audit", "host-key-reject",
		"host", host, "reason", cv.Err, "offered", certPin(leaf))
	return &HostKeyError{Offered: certPin(leaf), Stored: pin, Cert: leaf, CertErr: cv}
}

func dialFTP(cfg Config) (Client, error) {
	return dialFTPTLS(cfg, nil, cfg.Port == implicitFTPSPort)
}

// dialFTPTLS dials with explicit roots (nil = system roots) and the TLS mode
// spelled out, so tests need neither port 990 nor a system-trusted certificate.
func dialFTPTLS(cfg Config, roots *x509.CertPool, implicit bool) (Client, error) {
	// FTPS: certificate and host name checked against the system roots (a
	// private CA comes in through SSL_CERT_FILE / SSL_CERT_DIR) or the one
	// certificate the user accepted, nothing older than TLS 1.2, and one
	// session cache for the control and every data connection, which servers
	// that insist on TLS session reuse need
	if cfg.Protocol != "ftps" {
		return nil, ErrPlainFTP
	}
	pin := cfg.HostKey
	if !strings.HasPrefix(pin, certPinPrefix) {
		pin = "" // an SSH key left over from another protocol vouches for nothing here
	}
	tlsCfg := ftpsTLSConfig(cfg.Host, pin, roots)
	var dials atomic.Int32
	nets := &connSet{}
	opts := []ftp.DialOption{
		ftp.DialWithTimeout(15 * time.Second),
		ftp.DialWithDialFunc(func(network, address string) (net.Conn, error) {
			host, portText, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			port, err := strconv.Atoi(portText)
			if err != nil {
				return nil, err
			}
			conn, err := netguard.SafeDial(context.Background(), network, host, port, 15*time.Second)
			if err == nil {
				// jlaffaye/ftp sets no read deadlines of its own (only the
				// optional shut timeout, ftp.go:956-958) and its
				// DialWithTimeout is unused once a dial func is set
				// (ftp.go:121-131): without this a silent greeting or a data
				// connection gone quiet blocks forever
				nets.add(conn)
				conn = withIdleTimeout(conn)
			}
			// The first dial is the control connection, which the library
			// upgrades itself (AUTH TLS) unless the port is the implicit one,
			// where TLS starts before the greeting. Every later one is a data
			// connection: with a dial func the library hands it back as it
			// came, so after announcing PROT P it is wrapped here, or files
			// and listings would cross the network in clear text. The
			// handshake runs on the first read, as in the library, which
			// some servers need.
			if err != nil || (dials.Add(1) == 1 && !implicit) {
				return conn, err
			}
			return tls.Client(conn, tlsCfg), nil
		}),
	}
	if implicit {
		// Only sets the config (PBSZ/PROT P at login); the dial func above
		// does the handshakes
		opts = append(opts, ftp.DialWithTLS(tlsCfg))
	} else {
		opts = append(opts, ftp.DialWithExplicitTLS(tlsCfg))
	}
	conn, err := ftp.Dial(fmt.Sprintf("%s:%d", cfg.Host, cfg.Port), opts...)
	if err != nil {
		return nil, reviewableCert(err, cfg.Host, pin)
	}
	if err := conn.Login(cfg.Username, cfg.Password); err != nil {
		conn.Quit()
		// 530 is "not logged in": the server refused the credentials
		var perr *textproto.Error
		if errors.As(err, &perr) && perr.Code == ftp.StatusNotLoggedIn {
			return nil, &authError{err}
		}
		// after AUTH TLS the handshake runs with the first command, USER
		return nil, reviewableCert(err, cfg.Host, pin)
	}
	return &ftpClient{conn: conn, nets: nets}, nil
}

func (c *ftpClient) List(dir string) ([]Entry, error) {
	items, err := c.conn.List(dir)
	if err != nil {
		return nil, err
	}
	entries := make([]Entry, 0, len(items))
	for _, it := range items {
		if it.Name == "." || it.Name == ".." {
			continue
		}
		if it.Size > math.MaxInt64 {
			return nil, fmt.Errorf("file too large: %s", it.Name)
		}
		entries = append(entries, Entry{
			Name:    it.Name,
			Path:    path.Join(dir, it.Name),
			Size:    int64(it.Size),
			IsDir:   it.Type == ftp.EntryTypeFolder,
			ModTime: it.Time,
		})
	}
	return entries, nil
}

// ftpReader finishes the data connection transfer on Close.
type ftpReader struct{ resp *ftp.Response }

func (r *ftpReader) Read(p []byte) (int, error) { return r.resp.Read(p) }
func (r *ftpReader) Close() error               { return r.resp.Close() }

func (c *ftpClient) Open(p string, offset int64) (io.ReadCloser, error) {
	if offset < 0 {
		return nil, fmt.Errorf("negative offset")
	}
	resp, err := c.conn.RetrFrom(p, uint64(offset))
	if err != nil {
		return nil, err
	}
	return &ftpReader{resp: resp}, nil
}

func (c *ftpClient) Size(p string) (int64, error) {
	return c.conn.FileSize(p)
}

func (c *ftpClient) Close() error {
	return c.conn.Quit()
}
