package admin

import (
	"crypto/ecdh"
	"crypto/mlkem"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestVlessenc(t *testing.T) {
	now := time.Now()
	s, h := extensionService(t, &now)
	request(t, h, "POST", "/crypto/vlessenc", `{"mode":"invalid"}`, 400)
	for _, mode := range []string{"mlkem768", "x25519"} {
		body := ""
		if mode == "x25519" {
			body = `{"mode":"x25519"}`
		}
		var pair struct{ Mode, Encryption, Decryption string }
		if err := json.Unmarshal([]byte(request(t, h, "POST", "/crypto/vlessenc", body, 200)), &pair); err != nil || pair.Mode != mode {
			t.Fatal(mode, err)
		}
		secret, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(pair.Decryption, "mlkem768x25519plus.native.600s."))
		if err != nil {
			t.Fatal(err)
		}
		var public []byte
		if mode == "mlkem768" {
			k, err := mlkem.NewDecapsulationKey768(secret)
			if err != nil {
				t.Fatal(err)
			}
			public = k.EncapsulationKey().Bytes()
		} else {
			k, err := ecdh.X25519().NewPrivateKey(secret)
			if err != nil {
				t.Fatal(err)
			}
			public = k.PublicKey().Bytes()
		}
		if pair.Encryption != "mlkem768x25519plus.native.0rtt."+base64.RawURLEncoding.EncodeToString(public) {
			t.Fatal("public key mismatch")
		}
		if mode != "x25519" {
			continue
		}
		request(t, h, "POST", "/nodes", `{"id":"n"}`, 201)
		if _, err = s.DB.Exec(`INSERT INTO routes VALUES('r','g','n','in'); INSERT INTO managed_nodes VALUES('n',1); INSERT INTO publishers VALUES('n'); INSERT INTO inbound_publishers VALUES('n'); INSERT INTO inbound_v2_publishers VALUES('n')`); err != nil {
			t.Fatal(err)
		}
		const path = "/routes/r/endpoint"
		data := map[string]any{"host": "host.invalid", "port": 443, "vlessEncryption": pair.Encryption}
		put := func(status int) {
			t.Helper()
			b, _ := json.Marshal(data)
			request(t, h, "PUT", path, string(b), status)
		}
		put(400)
		data["vlessDecryption"] = pair.Decryption
		put(204)
		tx, err := s.DB.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if _, err = tx.Exec("UPDATE releases SET state='applied'"); err != nil {
			t.Fatal(err)
		}
		if err = FinishInbound(t.Context(), tx, "n", 1, true); err != nil {
			t.Fatal(err)
		}
		if err = tx.Commit(); err != nil {
			t.Fatal(err)
		}
		got := request(t, h, "GET", path, "", 200)
		if strings.Contains(got, "vlessDecryption") || strings.Contains(got, pair.Decryption) || !strings.Contains(got, pair.Encryption) {
			t.Fatal("wrong endpoint key visibility")
		}
		delete(data, "vlessDecryption")
		data["version"] = 1
		put(204)
	}
}
