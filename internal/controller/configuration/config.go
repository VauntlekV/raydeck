package configuration

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

var Invalid = errors.New("invalid xray configuration")

// Decode recursively so duplicate keys cannot hide static users from validation.
func decode(d *json.Decoder, depth int) (any, error) {
	if depth > 64 {
		return nil, Invalid
	}
	t, err := d.Token()
	if err != nil {
		return nil, Invalid
	}
	if s, ok := t.(string); ok && strings.Contains(s, "-----BEGIN ") && strings.Contains(s, "PRIVATE KEY-----") {
		return nil, Invalid
	}
	switch t {
	case json.Delim('{'):
		m := map[string]any{}
		for d.More() {
			k, e := d.Token()
			key, ok := k.(string)
			if e != nil || !ok {
				return nil, Invalid
			}
			key = strings.ToLower(key)
			if strings.EqualFold(key, "clients") {
				key = "clients"
			}
			if _, dup := m[key]; dup {
				return nil, Invalid
			}
			v, e := decode(d, depth+1)
			if e != nil {
				return nil, e
			}
			if key == "privatekey" || key == "decryption" || key == "echserverkeys" || key == "mldsa65seed" {
				secret, ok := v.(string)
				if !ok || secret != "" && !(key == "decryption" && secret == "none") {
					return nil, Invalid
				}
			}
			m[key] = v
		}
		_, err = d.Token()
		return m, err
	case json.Delim('['):
		a := []any{}
		for d.More() {
			v, e := decode(d, depth+1)
			if e != nil {
				return nil, e
			}
			a = append(a, v)
		}
		_, err = d.Token()
		return a, err
	}
	return t, nil
}
func clean(v any) bool {
	switch x := v.(type) {
	case map[string]any:
		for k, val := range x {
			if k == "clients" || k == "accounts" || k == "users" {
				a, ok := val.([]any)
				if !ok || len(a) > 0 {
					return false
				}
			}
			if !clean(val) {
				return false
			}
		}
	case []any:
		for _, val := range x {
			if !clean(val) {
				return false
			}
		}
	}
	return true
}
func Validate(ctx context.Context, tx *sql.Tx, node, body string) error {
	if len(body) > 256<<10 || !json.Valid([]byte(body)) {
		return Invalid
	}
	v, err := decode(json.NewDecoder(strings.NewReader(body)), 0)
	if err != nil {
		return Invalid
	}
	m, _ := v.(map[string]any)
	ins, _ := m["inbounds"].([]any)
	outs, _ := m["outbounds"].([]any)
	if ins == nil || len(outs) == 0 || !clean(ins) {
		return Invalid
	}
	tags := map[string]string{}
	for _, in := range ins {
		obj, _ := in.(map[string]any)
		tag, _ := obj["tag"].(string)
		proto, _ := obj["protocol"].(string)
		if proto == "" || tag == "" || tags[tag] != "" {
			return Invalid
		}
		tags[tag] = proto
	}
	rows, err := tx.QueryContext(ctx, "SELECT r.inbound_tag,coalesce(e.protocol,'vless') FROM routes r LEFT JOIN endpoints e ON e.route=r.id WHERE r.node_id=?", node)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var tag, wantProto string
		if err = rows.Scan(&tag, &wantProto); err != nil {
			return err
		}
		if wantProto == "" {
			wantProto = "vless"
		}
		if tags[tag] != wantProto {
			return Invalid
		}
	}
	return rows.Err()
}
