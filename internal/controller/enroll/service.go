package enroll

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"raydeck/internal/protocol"
	"time"
)

type Authority struct {
	db     *sql.DB
	origin string
	ca     *x509.Certificate
	key    ed25519.PrivateKey
	TLS    *tls.Config
}

func template(name string, life time.Duration) (*x509.Certificate, error) {
	n, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, err
	}
	return &x509.Certificate{SerialNumber: n, Subject: pkix.Name{CommonName: name}, NotBefore: time.Now().Add(-5 * time.Minute), NotAfter: time.Now().Add(life), KeyUsage: x509.KeyUsageDigitalSignature}, nil
}

// The seed never leaves the controller. Persist the exact trust anchor across restarts.
func Open(db *sql.DB, origin, path string) (*Authority, error) {
	u, e := url.Parse(origin)
	if e != nil || u.Scheme != "https" || u.Hostname() == "" || (origin != "https://"+u.Host && origin != "https://"+u.Host+"/agent") || u.User != nil {
		return nil, errors.New("invalid agent origin")
	}
	data, e := os.ReadFile(path)
	if os.IsNotExist(e) {
		var used bool
		if err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM agent_enrollment)").Scan(&used); err != nil {
			return nil, err
		}
		if used {
			return nil, errors.New("missing enrollment CA; restore local/agent-ca from backup")
		}
		pub, key, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return nil, err
		}
		root, err := template("Raydeck enrollment CA", 10*365*24*time.Hour)
		if err != nil {
			return nil, err
		}
		root.IsCA = true
		root.BasicConstraintsValid = true
		root.KeyUsage = x509.KeyUsageCertSign
		der, err := x509.CreateCertificate(rand.Reader, root, root, pub, key)
		if err != nil {
			return nil, err
		}
		data = append(key.Seed(), der...)
		f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return nil, err
		}
		_, e = f.Write(data)
		if err = f.Close(); err != nil {
			return nil, err
		}
	}
	if e != nil {
		return nil, e
	}
	if len(data) <= ed25519.SeedSize {
		return nil, errors.New("invalid CA file")
	}
	root, e := x509.ParseCertificate(data[ed25519.SeedSize:])
	if e != nil {
		return nil, e
	}
	a := &Authority{db: db, origin: origin, ca: root, key: ed25519.NewKeyFromSeed(data[:ed25519.SeedSize])}
	pub, key, e := ed25519.GenerateKey(rand.Reader)
	if e != nil {
		return nil, e
	}
	leaf, e := template(u.Hostname(), time.Until(root.NotAfter))
	if e != nil {
		return nil, e
	}
	leaf.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	if ip := net.ParseIP(u.Hostname()); ip != nil {
		leaf.IPAddresses = []net.IP{ip}
	} else {
		leaf.DNSNames = []string{u.Hostname()}
	}
	der, e := x509.CreateCertificate(rand.Reader, leaf, root, pub, a.key)
	if e != nil {
		return nil, e
	}
	pool := x509.NewCertPool()
	pool.AddCert(root)
	a.TLS = &tls.Config{MinVersion: tls.VersionTLS13, ClientCAs: pool, ClientAuth: tls.VerifyClientCertIfGiven, Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	return a, nil
}

func (a *Authority) Invite(ctx context.Context, id string) (string, error) {
	v := protocol.Invitation{Origin: a.origin, Root: a.ca.Raw, ID: id, Ticket: rand.Text()}
	sum := sha256.Sum256([]byte(v.Ticket))
	r, e := a.db.ExecContext(ctx, `INSERT INTO agent_enrollment(node,ticket,expires)
 SELECT id,?,? FROM nodes WHERE id=? AND major=0 AND last_seen=0
 ON CONFLICT(node) DO UPDATE SET ticket=excluded.ticket,expires=excluded.expires WHERE agent_enrollment.fingerprint IS NULL`, sum[:], time.Now().Add(10*time.Minute).UnixMilli(), id)
	if e != nil {
		return "", e
	}
	if n, e := r.RowsAffected(); e != nil || n != 1 {
		return "", sql.ErrNoRows
	}
	b, e := json.Marshal(v)
	return base64.RawURLEncoding.EncodeToString(b), e
}

func (a *Authority) sign(id string, pub ed25519.PublicKey) ([]byte, error) {
	t, e := template(id, 90*24*time.Hour)
	if e != nil {
		return nil, e
	}
	t.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}
	return x509.CreateCertificate(rand.Reader, t, a.ca, pub, a.key)
}

func (a *Authority) join(r *http.Request) ([]byte, error) {
	var in protocol.Enrollment
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if dec.Decode(&in) != nil || !errors.Is(dec.Decode(&struct{}{}), io.EOF) || in.Ticket == "" {
		return nil, sql.ErrNoRows
	}
	sum := sha256.Sum256([]byte(in.Ticket))
	var id string
	if e := a.db.QueryRowContext(r.Context(), "SELECT node FROM agent_enrollment WHERE ticket=? AND expires>?", sum[:], time.Now().UnixMilli()).Scan(&id); e != nil {
		return nil, e
	}
	csr, e := x509.ParseCertificateRequest(in.CSR)
	if e != nil || csr.CheckSignature() != nil {
		return nil, sql.ErrNoRows
	}
	pub, ok := csr.PublicKey.(ed25519.PublicKey)
	if !ok {
		return nil, sql.ErrNoRows
	}
	der, e := a.sign(id, pub)
	if e != nil {
		return nil, e
	}
	fp := sha256.Sum256(csr.RawSubjectPublicKeyInfo)
	res, e := a.db.ExecContext(r.Context(), `UPDATE agent_enrollment SET ticket=NULL,fingerprint=? WHERE ticket=? AND expires>? AND node=? AND node IN(SELECT id FROM nodes WHERE major=0 AND last_seen=0)`, fp[:], sum[:], time.Now().UnixMilli(), id)
	if e != nil {
		return nil, e
	}
	if n, e := res.RowsAffected(); e != nil || n != 1 {
		return nil, sql.ErrNoRows
	}
	return der, nil
}

func (a *Authority) Handler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.TLS == nil {
			w.WriteHeader(403)
			return
		}
		if r.URL.Path == "/v1/enroll" && r.Method == "POST" {
			r.Body = http.MaxBytesReader(w, r.Body, 4096)
			der, e := a.join(r)
			if e != nil {
				w.WriteHeader(403)
				return
			}
			w.Header().Set("Content-Type", "application/pkix-cert")
			w.Write(der)
			return
		}
		if len(r.TLS.VerifiedChains) == 0 {
			w.WriteHeader(403)
			return
		}
		cert := r.TLS.VerifiedChains[0][0]
		fp := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
		var ok int
		if a.db.QueryRowContext(r.Context(), "SELECT 1 FROM agent_enrollment a LEFT JOIN node_certificates c ON c.node_id=a.node WHERE coalesce(c.cn,a.node)=? AND a.fingerprint=?", cert.Subject.CommonName, fp[:]).Scan(&ok) != nil {
			w.WriteHeader(403)
			return
		}
		if r.URL.Path == "/v1/renew" && r.Method == "POST" {
			pub, valid := cert.PublicKey.(ed25519.PublicKey)
			if !valid {
				w.WriteHeader(403)
				return
			}
			der, e := a.sign(cert.Subject.CommonName, pub)
			if e != nil {
				w.WriteHeader(500)
				return
			}
			w.Header().Set("Content-Type", "application/pkix-cert")
			w.Write(der)
			return
		}
		next.ServeHTTP(w, r)
	})
}
