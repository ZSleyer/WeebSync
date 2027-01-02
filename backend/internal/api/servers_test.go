package api

import (
	"crypto/ed25519"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ch4d1/weebsync/internal/remote"
	"github.com/ch4d1/weebsync/internal/remote/pool"
	"github.com/ch4d1/weebsync/internal/secret"
	"golang.org/x/crypto/ssh"
)

func TestServerColor(t *testing.T) {
	if err := secret.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	mux, s, _, userC, _, _ := setupUsersTest(t)
	s.Conns = pool.New()
	body := `{"name":"seedbox","protocol":"sftp","host":"example.com","username":"u","password":"p","color":"violet"}`
	if rec := doReq(mux, "POST", "/api/servers", body, userC); rec.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	if rec := doReq(mux, "POST", "/api/servers", `{"name":"x","protocol":"sftp","host":"h","username":"u","password":"p","color":"plaid"}`, userC); rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown colour: got %d, want 400", rec.Code)
	}
	rec := doReq(mux, "GET", "/api/servers", "", userC)
	var list []serverInfo
	json.Unmarshal(rec.Body.Bytes(), &list)
	if len(list) != 1 || list[0].Color != "violet" {
		t.Fatalf("list = %+v", list)
	}
	upd := `{"name":"seedbox","protocol":"sftp","host":"example.com","username":"u","color":"teal"}`
	if rec := doReq(mux, "PUT", "/api/servers/"+strconv.FormatInt(list[0].ID, 10), upd, userC); rec.Code != http.StatusOK {
		t.Fatalf("update: %d %s", rec.Code, rec.Body)
	}
	rec = doReq(mux, "GET", "/api/servers", "", userC)
	json.Unmarshal(rec.Body.Bytes(), &list)
	if list[0].Color != "teal" {
		t.Fatalf("after update = %q", list[0].Color)
	}
}

func TestServerNameTrimmed(t *testing.T) {
	if err := secret.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	mux, s, _, userC, _, _ := setupUsersTest(t)
	s.Conns = pool.New()
	blank := `{"name":"   ","protocol":"sftp","host":"example.com","username":"u","password":"p"}`
	if rec := doReq(mux, "POST", "/api/servers", blank, userC); rec.Code != http.StatusBadRequest {
		t.Fatalf("blank name on create: got %d, want 400", rec.Code)
	}
	body := `{"name":"  seedbox  ","protocol":"sftp","host":"example.com","username":"u","password":"p"}`
	if rec := doReq(mux, "POST", "/api/servers", body, userC); rec.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	rec := doReq(mux, "GET", "/api/servers", "", userC)
	var list []serverInfo
	json.Unmarshal(rec.Body.Bytes(), &list)
	if len(list) != 1 || list[0].Name != "seedbox" {
		t.Fatalf("list = %+v", list)
	}
	path := "/api/servers/" + strconv.FormatInt(list[0].ID, 10)
	if rec := doReq(mux, "PUT", path, `{"name":" \t ","protocol":"sftp","host":"example.com","username":"u"}`, userC); rec.Code != http.StatusBadRequest {
		t.Fatalf("blank name on update: got %d, want 400", rec.Code)
	}
}

func TestServerListShowsPinnedHostKey(t *testing.T) {
	if err := secret.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	mux, s, _, userC, _, _ := setupUsersTest(t)
	s.Conns = pool.New()
	body := `{"name":"seedbox","protocol":"sftp","host":"example.com","username":"u","password":"p"}`
	if rec := doReq(mux, "POST", "/api/servers", body, userC); rec.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	list := func() []serverInfo {
		var l []serverInfo
		json.Unmarshal(doReq(mux, "GET", "/api/servers", "", userC).Body.Bytes(), &l)
		return l
	}
	l := list()
	if l[0].HostKey != "" {
		t.Fatalf("no key pinned yet, got %q", l[0].HostKey)
	}
	pub, _, _ := ed25519.GenerateKey(nil)
	sk, _ := ssh.NewPublicKey(pub)
	key := base64.StdEncoding.EncodeToString(sk.Marshal())
	path := "/api/servers/" + strconv.FormatInt(l[0].ID, 10) + "/trust-hostkey"
	if rec := doReq(mux, "POST", path, `{"key":"`+key+`"}`, userC); rec.Code != http.StatusOK {
		t.Fatalf("trust: %d %s", rec.Code, rec.Body)
	}
	if got := list()[0].HostKey; !strings.HasPrefix(got, "ssh-ed25519 SHA256:") {
		t.Fatalf("fingerprint = %q", got)
	}
}

// The whole review of an FTPS certificate that does not verify: the 409 names
// it, accepting pins it, and a changed protocol forgets it again.
func TestServerCertReview(t *testing.T) {
	if err := secret.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "example.com"},
		NotBefore: time.Now().Add(-48 * time.Hour), NotAfter: time.Now().Add(-24 * time.Hour)}
	pub, priv, _ := ed25519.GenerateKey(nil)
	der, err := x509.CreateCertificate(nil, tmpl, tmpl, pub, priv)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	pin := "x509-sha256:" + strings.Repeat("ab", 32)

	rec := httptest.NewRecorder()
	writeDialErr(rec, &remote.HostKeyError{Offered: pin, Cert: cert, CertErr: x509.UnknownAuthorityError{}})
	var c HostKeyConflict
	json.Unmarshal(rec.Body.Bytes(), &c)
	if rec.Code != http.StatusConflict || c.Code != "cert_unknown" || c.NewKey != pin || c.Cert == nil || !c.Cert.Expired || !c.Cert.SelfSigned {
		t.Fatalf("conflict: %d %s", rec.Code, rec.Body)
	}

	mux, s, _, userC, _, _ := setupUsersTest(t)
	s.Conns = pool.New()
	server := func(proto string) string {
		return `{"name":"seedbox","protocol":"` + proto + `","host":"example.com","username":"u","password":""}`
	}
	if rec := doReq(mux, "POST", "/api/servers", strings.Replace(server("ftps"), `"password":""`, `"password":"p"`, 1), userC); rec.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	get := func() serverInfo {
		var l []serverInfo
		json.Unmarshal(doReq(mux, "GET", "/api/servers", "", userC).Body.Bytes(), &l)
		return l[0]
	}
	path := "/api/servers/" + strconv.FormatInt(get().ID, 10)
	if rec := doReq(mux, "POST", path+"/trust-hostkey", `{"key":"`+pin+`"}`, userC); rec.Code != http.StatusOK {
		t.Fatalf("trust: %d %s", rec.Code, rec.Body)
	}
	doReq(mux, "PUT", path, server("ftps"), userC)
	if got := get().HostKey; !strings.HasPrefix(got, "SHA256 ab:ab:") {
		t.Fatalf("fingerprint after an unrelated edit = %q", got)
	}
	doReq(mux, "PUT", path, server("sftp"), userC)
	if got := get().HostKey; got != "" {
		t.Fatalf("pin survived the protocol change: %q", got)
	}
}
