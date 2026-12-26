package admin

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"database/sql"
	"encoding/binary"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

type credentials struct {
	Username string `json:"username"`
	Password string `json:"password"`
	Code     string `json:"code"`
}

func (c credentials) valid() bool {
	return validUsername(c.Username) && validPassword(c.Password)
}
func validUsername(name string) bool {
	return name != "" && strings.TrimSpace(name) == name && utf8.RuneCountInString(name) <= 64 && strings.IndexFunc(name, unicode.IsControl) < 0
}
func validPassword(password string) bool {
	n := utf8.RuneCountInString(password)
	return n >= 12 && n <= 128 && strings.TrimSpace(password) != ""
}

var (
	argon2Time   uint32 = 3
	argon2Memory uint32 = 64 * 1024
)

func passwordHash(password string, salt []byte) []byte {
	return argon2.IDKey([]byte(password), salt, argon2Time, argon2Memory, 1, 32)
}

// RFC 6238 with the common six-digit SHA-1 profile.
func dynamicCode(secret []byte, step int64) string {
	mac := hmac.New(sha1.New, secret)
	mac.Write(binary.BigEndian.AppendUint64(nil, uint64(step)))
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 15
	return fmt.Sprintf("%06d", (binary.BigEndian.Uint32(sum[offset:])&0x7fffffff)%1000000)
}

func matchStep(secret []byte, code string, now time.Time) int64 {
	current := now.Unix() / 30
	for _, step := range []int64{current, current - 1, current + 1} {
		if subtle.ConstantTimeCompare([]byte(dynamicCode(secret, step)), []byte(code)) == 1 {
			return step
		}
	}
	return -1
}

func initialized(db *sql.DB) (bool, error) {
	var exists bool
	err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM console_owner)").Scan(&exists)
	return exists, err
}

func (c credentials) bind(db *sql.DB, secret []byte, now time.Time) (bool, error) {
	step := matchStep(secret, c.Code, now)
	if step < 0 {
		return false, nil
	}
	salt := make([]byte, 16)
	rand.Read(salt)
	_, err := db.Exec("INSERT INTO console_owner(id,username,salt,password_hash,totp_secret,last_step) VALUES(1,?,?,?,?,?)", c.Username, salt, passwordHash(c.Password, salt), secret, step)
	return err == nil, err
}

func (c credentials) login(db *sql.DB, now time.Time) (bool, error) {
	var name string
	var salt, hash, secret []byte
	var enabled bool
	err := db.QueryRow("SELECT username,salt,password_hash,totp_secret,coalesce(totp_enabled,1) FROM console_owner LEFT JOIN owner_meta USING(id) WHERE id=1").Scan(&name, &salt, &hash, &secret, &enabled)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if subtle.ConstantTimeCompare(passwordHash(c.Password, salt), hash) != 1 || name != c.Username {
		return false, nil
	}
	if !enabled {
		return true, nil
	}
	step := matchStep(secret, c.Code, now)
	if step < 0 {
		return false, nil
	}
	result, err := db.Exec("UPDATE console_owner SET last_step=? WHERE id=1 AND last_step<? AND totp_secret=?", step, step, secret)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n == 1, err
}
