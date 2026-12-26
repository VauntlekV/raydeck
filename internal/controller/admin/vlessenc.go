package admin

import (
	"crypto/ecdh"
	"crypto/mlkem"
	"crypto/rand"
	"encoding/base64"
	"net/http"
)

func vlessenc(w http.ResponseWriter, r *http.Request) {
	mode := "mlkem768"
	if r.ContentLength != 0 {
		v, ok := read[struct {
			Mode string `json:"mode"`
		}](w, r)
		if !ok {
			return
		}
		if v.Mode != "" {
			mode = v.Mode
		}
	}
	var secret, public []byte
	switch mode {
	case "mlkem768":
		dk, err := mlkem.GenerateKey768()
		if err != nil {
			fail(w, err)
			return
		}
		secret, public = dk.Bytes(), dk.EncapsulationKey().Bytes()
	case "x25519":
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			fail(w, err)
			return
		}
		secret, public = key.Bytes(), key.PublicKey().Bytes()
	default:
		fail(w, ErrInput)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	respond(w, 200, map[string]string{"mode": mode,
		"decryption": "mlkem768x25519plus.native.600s." + base64.RawURLEncoding.EncodeToString(secret),
		"encryption": "mlkem768x25519plus.native.0rtt." + base64.RawURLEncoding.EncodeToString(public)})
}
