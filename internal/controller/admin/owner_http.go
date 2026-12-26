package admin

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base32"
	"errors"
	"net/http"
	"sync"
	"time"
)

func updateOwner(ctx context.Context, tx *sql.Tx, now time.Time, enabled *bool) error {
	return changed(tx.ExecContext(ctx, `INSERT INTO owner_meta SELECT id,coalesce(?1,1),?2 FROM console_owner WHERE id=1
ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,totp_enabled=coalesce(?1,totp_enabled)`, enabled, now.UnixMilli()))
}

func (s Service) ownerRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /owner", func(w http.ResponseWriter, r *http.Request) {
		var name string
		var enabled bool
		var updated int64
		err := s.DB.QueryRowContext(r.Context(), "SELECT username,coalesce(totp_enabled,1),coalesce(updated_at,0) FROM console_owner LEFT JOIN owner_meta USING(id) WHERE id=1").Scan(&name, &enabled, &updated)
		result(w, map[string]any{"username": name, "totpEnabled": enabled, "updatedAt": updated}, err)
	})
	m.HandleFunc("PUT /owner/username", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			Username string `json:"username"`
		}](w, r)
		if !ok {
			return
		}
		if !validUsername(v.Username) {
			fail(w, ErrInput)
			return
		}
		ctx := r.Context()
		done(w, s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			if err := changed(tx.ExecContext(ctx, "UPDATE console_owner SET username=? WHERE id=1", v.Username)); err != nil {
				return err
			}
			return updateOwner(ctx, tx, now, nil)
		}))
	})
	m.HandleFunc("PUT /owner/password", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			Current string `json:"currentPassword"`
			New     string `json:"newPassword"`
		}](w, r)
		if !ok {
			return
		}
		ctx := r.Context()
		invalid := errors.New("invalid_password")
		err := s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			var salt, hash []byte
			if err := tx.QueryRowContext(ctx, "SELECT salt,password_hash FROM console_owner WHERE id=1").Scan(&salt, &hash); err != nil {
				return err
			}
			if subtle.ConstantTimeCompare(passwordHash(v.Current, salt), hash) != 1 {
				return invalid
			}
			if !validPassword(v.New) {
				return ErrInput
			}
			salt = make([]byte, 16)
			rand.Read(salt)
			if err := changed(tx.ExecContext(ctx, "UPDATE console_owner SET salt=?,password_hash=? WHERE id=1", salt, passwordHash(v.New, salt))); err != nil {
				return err
			}
			return updateOwner(ctx, tx, now, nil)
		})
		if errors.Is(err, invalid) {
			respond(w, 401, map[string]string{"error": invalid.Error()})
			return
		}
		done(w, err)
	})
	var mu sync.Mutex
	var secret []byte
	var expires time.Time
	m.HandleFunc("POST /owner/totp/begin", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		secret = make([]byte, 20)
		rand.Read(secret)
		expires = s.Now().Add(setupLifetime)
		respond(w, 200, map[string]string{"secret": base32.StdEncoding.EncodeToString(secret)})
	})
	m.HandleFunc("POST /owner/totp/confirm", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			Code string `json:"code"`
		}](w, r)
		if !ok {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		now := s.Now()
		if secret == nil || !now.Before(expires) {
			secret = nil
			respond(w, 403, map[string]string{"error": "setup_expired"})
			return
		}
		step := matchStep(secret, v.Code, now)
		if step < 0 {
			respond(w, 401, map[string]string{"error": "invalid_code"})
			return
		}
		ctx := r.Context()
		err := s.write(ctx, func(tx *sql.Tx, t time.Time) error {
			if err := changed(tx.ExecContext(ctx, "UPDATE console_owner SET totp_secret=?,last_step=? WHERE id=1", secret, step)); err != nil {
				return err
			}
			enabled := true
			return updateOwner(ctx, tx, t, &enabled)
		})
		if err == nil {
			secret = nil
		}
		done(w, err)
	})
	m.HandleFunc("DELETE /owner/totp", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		secret = nil
		enabled := false
		done(w, s.write(r.Context(), func(tx *sql.Tx, t time.Time) error { return updateOwner(r.Context(), tx, t, &enabled) }))
	})
}
