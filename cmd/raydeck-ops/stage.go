package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

func fingerprint(value string) string {
	if value == "" {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(value)))
}

type candidate struct {
	tags                                     []string
	credential, sub, issue                   string
	enabled                                  bool
	quota, expiry, up, down, limit, external int64
}

func column(db *sql.DB, table, name string) (bool, error) {
	var yes bool
	err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM pragma_table_info(?) WHERE name=?)`, table, name).Scan(&yes)
	return yes, err
}
func readLegacy(db *sql.DB) (map[string]*candidate, error) {
	var ok string
	if err := db.QueryRow("PRAGMA quick_check").Scan(&ok); err != nil || ok != "ok" {
		return nil, errors.New("invalid snapshot")
	}
	normalized, err := column(db, "clients", "email")
	if err != nil {
		return nil, err
	}
	clients := `SELECT json_extract(j.value,'$.email'),i.tag,json_extract(j.value,'$.id'),json_extract(j.value,'$.subId'),json_extract(j.value,'$.limitIp'),json_extract(j.value,'$.enable'),0,json_extract(j.value,'$.totalGB'),json_extract(j.value,'$.expiryTime') FROM inbounds i,json_each(i.settings,'$.clients') j`
	if normalized {
		fields := []string{"''", "''", "0", "NULL", "NULL"}
		for i, key := range []string{"uuid", "sub_id", "limit_ip", "total_gb", "expiry_time"} {
			has, e := column(db, "clients", key)
			if e != nil {
				return nil, e
			}
			if has {
				fields[i] = "c." + key
			}
		}
		external := "0"
		hasLinks, e := column(db, "client_external_links", "client_id")
		if e != nil {
			return nil, e
		}
		if hasLinks {
			external = "(SELECT count(*) FROM client_external_links l WHERE l.client_id=c.id)"
		}
		clients = `SELECT c.email,i.tag,` + strings.Join(fields[:3], ",") + `,c.enable,` + external + "," + strings.Join(fields[3:], ",") + ` FROM clients c LEFT JOIN client_inbounds b ON b.client_id=c.id LEFT JOIN inbounds i ON i.id=b.inbound_id`
	}
	// A traffic row is per account, even when several inbound bindings reference it.
	rows, err := db.Query(`WITH bindings(email,tag,credential,sub,lim,enabled,external,quota,expires) AS (` + clients + `)
 SELECT coalesce(t.email,b.email,''),coalesce(b.tag,''),coalesce(b.credential,''),coalesce(b.sub,''),coalesce(b.lim,0),
 coalesce(t.enable AND b.enabled,0),coalesce(t.total,b.quota,0),coalesce(t.expiry_time,b.expires,0),coalesce(t.up,0),coalesce(t.down,0),
 t.total IS NULL OR t.expiry_time IS NULL OR t.up IS NULL OR t.down IS NULL,coalesce(b.external,0),
 coalesce(b.quota!=t.total,0) OR coalesce(b.expires!=t.expiry_time,0)
 FROM client_traffics t FULL JOIN bindings b ON b.email=t.email`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]*candidate{}
	for rows.Next() {
		var account, tag, key, sub string
		var missing, mismatch bool
		var c candidate
		if err = rows.Scan(&account, &tag, &key, &sub, &c.limit, &c.enabled, &c.quota, &c.expiry, &c.up, &c.down, &missing, &c.external, &mismatch); err != nil {
			return nil, err
		}
		if strings.TrimSpace(account) == "" || len(account) > 256 {
			return nil, errors.New("invalid snapshot account")
		}
		c.credential = fingerprint(key)
		c.sub = fingerprint(sub)
		switch {
		case missing:
			c.issue = "missing_traffic"
		case tag == "":
			c.issue = "missing_binding"
		case mismatch:
			c.issue = "terms_mismatch"
		case c.up < 0 || c.down < 0 || c.limit < 0:
			c.issue = "invalid_counter"
		}
		if prev := out[account]; prev != nil {
			if slices.Contains(prev.tags, tag) || prev.credential != c.credential || prev.sub != c.sub || prev.limit != c.limit || prev.enabled != c.enabled || prev.up != c.up || prev.down != c.down || prev.quota != c.quota || prev.expiry != c.expiry || c.issue != "" {
				prev.issue = "ambiguous_binding"
			}
			prev.tags = append(prev.tags, tag)
		} else {
			c.tags = []string{tag}
			out[account] = &c
		}
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return nil, errors.New("empty snapshot")
	}
	return out, nil
}
func stage(target, node, source string) error {
	if !regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`).MatchString(node) {
		return errors.New("invalid source node")
	}
	src, err := standalone(source)
	if err != nil {
		return err
	}
	defer src.Close()
	list, err := readLegacy(src)
	if err != nil {
		return errors.New("unsupported or inconsistent 3x-ui snapshot")
	}
	db, err := openFile(target, "mode=rw")
	if err != nil {
		return err
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var version int
	if err = tx.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version < 12 || version > 28 {
		return errors.New("staging requires controller schema 012..028")
	}
	var ready bool
	if err = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?) AND EXISTS(SELECT 1 FROM sqlite_schema WHERE name='legacy_clients') AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='client_traffics')`, node).Scan(&ready); err != nil || !ready {
		return errors.New("expected upgraded controller and registered source node")
	}
	if _, err = tx.Exec(`DELETE FROM legacy_clients WHERE source=? AND seat IS NULL`, node); err != nil {
		return err
	}
	if _, err = tx.Exec("UPDATE legacy_clients SET issue='source_missing',latest_upload=NULL,latest_download=NULL WHERE source=? AND seat IS NOT NULL", node); err != nil {
		return err
	}
	for account, c := range list {
		slices.Sort(c.tags)
		_, err = tx.Exec(`INSERT INTO legacy_clients(id,source,account,tags,credential_ref,subscription_ref,enabled,quota,expires,upload,download,ip_limit,external_links,issue)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,account) DO UPDATE SET
 latest_upload=excluded.upload,latest_download=excluded.download,
 issue=CASE WHEN excluded.issue!='' THEN excluded.issue
 WHEN excluded.credential_ref!=legacy_clients.credential_ref OR excluded.subscription_ref!=legacy_clients.subscription_ref
 OR excluded.tags!=legacy_clients.tags OR excluded.external_links!=legacy_clients.external_links
 OR excluded.ip_limit!=legacy_clients.ip_limit OR excluded.enabled!=legacy_clients.enabled
 OR excluded.quota!=legacy_clients.quota OR excluded.expires!=legacy_clients.expires THEN 'source_changed'
 WHEN excluded.upload!=legacy_clients.upload OR excluded.download!=legacy_clients.download THEN 'counter_changed' ELSE '' END`, rand.Text(), node, account, strings.Join(c.tags, ","), c.credential, c.sub, c.enabled, c.quota, c.expiry, c.up, c.down, c.limit, c.external, c.issue)
		if err != nil {
			return errors.New("snapshot staging failed")
		}
	}
	return tx.Commit()
}
