package admin

import (
	"crypto/subtle"
	"database/sql"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type Runtime struct {
	AdminListen, PublicListen, AgentMode, AgentListen, AgentOrigin string
}

type OriginSettings struct {
	write   sync.Mutex
	current atomic.Pointer[originInfo]
}

type originInfo struct {
	Origin   string `json:"publicOrigin"`
	Source   string `json:"publicOriginSource"`
	Editable bool   `json:"publicOriginEditable"`
}

func (s Service) origin() originInfo {
	if s.Origin != nil {
		return *s.Origin.current.Load()
	}
	return originInfo{"", "unset", true}
}

var dnsLabel = regexp.MustCompile("^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")

func ParseOrigin(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Hostname() == "" || strings.HasSuffix(u.Host, ":") || (raw != "https://"+u.Host && raw != "https://"+u.Host+"/") {
		return "", ErrInput
	}
	if port := u.Port(); port != "" {
		n, e := strconv.ParseUint(port, 10, 16)
		if e != nil || n == 0 {
			return "", ErrInput
		}
	}
	host := u.Hostname()
	if ip, e := netip.ParseAddr(host); e == nil {
		if ip.Zone() != "" || ip.Is6() != strings.HasPrefix(u.Host, "[") {
			return "", ErrInput
		}
	} else {
		if len(host) > 253 || strings.ContainsAny(u.Host, "[]") || strings.Trim(host, "0123456789.") == "" {
			return "", ErrInput
		}
		for _, label := range strings.Split(host, ".") {
			if !dnsLabel.MatchString(label) {
				return "", ErrInput
			}
		}
	}
	return "https://" + u.Host, nil
}

func databaseOrigin(value string) *originInfo {
	source := "database"
	if value == "" {
		source = "unset"
	}
	return &originInfo{value, source, true}
}

func LoadOrigin(db *sql.DB, env, initial string) (*OriginSettings, error) {
	o := new(OriginSettings)
	if env != "" {
		v, err := ParseOrigin(env)
		if err != nil {
			return nil, errors.New("invalid RAYDECK_PUBLIC_ORIGIN")
		}
		o.current.Store(&originInfo{v, "env", false})
		return o, nil
	}
	var v string
	err := db.QueryRow("SELECT public_origin FROM public_settings WHERE id=1").Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		v, err = ParseOrigin(initial)
		if err == nil && v != "" {
			_, err = db.Exec("INSERT INTO public_settings VALUES(1,?,?)", v, time.Now().UnixMilli())
		}
	}
	if err != nil {
		return nil, err
	}
	v, err = ParseOrigin(v)
	if err != nil {
		return nil, err
	}
	o.current.Store(databaseOrigin(v))
	return o, nil
}

func (s Service) putOrigin(w http.ResponseWriter, r *http.Request) {
	if !s.origin().Editable {
		respond(w, 409, map[string]string{"error": "public_origin_locked"})
		return
	}
	v, ok := read[struct {
		Origin   *string `json:"origin"`
		Password string  `json:"currentPassword"`
		Code     string  `json:"code"`
	}](w, r)
	if !ok {
		return
	}
	if v.Origin == nil {
		fail(w, ErrInput)
		return
	}
	value, err := ParseOrigin(*v.Origin)
	if err != nil {
		fail(w, err)
		return
	}
	if s.Origin == nil {
		fail(w, errors.New("missing origin settings"))
		return
	}
	s.Origin.write.Lock()
	defer s.Origin.write.Unlock()
	passwordErr, codeErr := errors.New("invalid_password"), errors.New("invalid_code")
	ctx := r.Context()
	err = s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		var salt, hash, secret []byte
		var enabled bool
		var last int64
		err := tx.QueryRowContext(ctx, "SELECT salt,password_hash,totp_secret,last_step,coalesce(totp_enabled,1) FROM console_owner LEFT JOIN owner_meta USING(id) WHERE id=1").Scan(&salt, &hash, &secret, &last, &enabled)
		if err == sql.ErrNoRows {
			return passwordErr
		}
		if err != nil {
			return err
		}
		if !validPassword(v.Password) || subtle.ConstantTimeCompare(passwordHash(v.Password, salt), hash) != 1 {
			return passwordErr
		}
		if enabled {
			step := matchStep(secret, v.Code, now)
			if step < 0 || step <= last {
				return codeErr
			}
			if _, err = tx.ExecContext(ctx, "UPDATE console_owner SET last_step=? WHERE id=1", step); err != nil {
				return err
			}
		}
		if _, err = tx.ExecContext(ctx, "INSERT INTO public_settings VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET public_origin=excluded.public_origin,updated_at=excluded.updated_at", value, now.UnixMilli()); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "INSERT INTO audit_events(at,action,target,version,result) VALUES(?,'settings','public_origin',0,'ok')", now.UnixMilli())
		return err
	})
	if err == passwordErr || err == codeErr {
		respond(w, 401, map[string]string{"error": err.Error()})
		return
	}
	if err != nil {
		fail(w, err)
		return
	}
	info := databaseOrigin(value)
	s.Origin.current.Store(info)
	respond(w, 200, info)
}
