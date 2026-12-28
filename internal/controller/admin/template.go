package admin

import (
	"context"
	"database/sql"
	_ "embed"
	"net/http"
	"raydeck/internal/controller/subscriptions"
	"strings"
	"time"
)

//go:embed mihomo.yaml
var defaultTemplate string

const nodeNameKey = "subscription_node_name_template"

func LoadNodeNameTemplate(ctx context.Context, db interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}) (string, bool, error) {
	var raw string
	err := db.QueryRowContext(ctx, "SELECT value FROM controller_settings WHERE key=?", nodeNameKey).Scan(&raw)
	if err != nil && err != sql.ErrNoRows {
		return "", false, err
	}
	tpl, ok := subscriptions.ValidateNodeNameTemplate(raw)
	if !ok || tpl == "" || tpl == subscriptions.DefaultNodeNameTemplate {
		return subscriptions.DefaultNodeNameTemplate, true, nil
	}
	return tpl, false, nil
}

func nodeNameView(tpl string, def bool) map[string]any {
	return map[string]any{"template": tpl, "defaultTemplate": subscriptions.DefaultNodeNameTemplate, "isDefault": def, "variables": subscriptions.NodeNameVariables()}
}

func (s Service) saveNodeNameTemplate(w http.ResponseWriter, r *http.Request) {
	var tpl string
	if r.Method == http.MethodPut {
		input, ok := read[struct {
			Template *string `json:"template"`
		}](w, r)
		if !ok {
			return
		}
		if input.Template == nil {
			fail(w, ErrInput)
			return
		}
		tpl, ok = subscriptions.ValidateNodeNameTemplate(*input.Template)
		if !ok {
			fail(w, ErrInput)
			return
		}
	}
	reset := tpl == "" || tpl == subscriptions.DefaultNodeNameTemplate
	err := s.write(r.Context(), func(tx *sql.Tx, t time.Time) error {
		var err error
		status := "saved"
		if reset {
			status = "reset"
			_, err = tx.Exec("DELETE FROM controller_settings WHERE key=?", nodeNameKey)
		} else {
			_, err = tx.Exec("INSERT INTO controller_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", nodeNameKey, tpl)
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec("INSERT INTO audit_events(at,action,target,version,result) VALUES(?,'settings',?,0,?)", t.UnixMilli(), nodeNameKey, status)
		return err
	})
	if r.Method == http.MethodDelete {
		done(w, err)
		return
	}
	if reset {
		tpl = subscriptions.DefaultNodeNameTemplate
	}
	result(w, nodeNameView(tpl, reset), err)
}

func (s Service) templateRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /subscriptions/node-name-template", func(w http.ResponseWriter, r *http.Request) {
		tpl, def, err := LoadNodeNameTemplate(r.Context(), s.DB)
		result(w, nodeNameView(tpl, def), err)
	})
	m.HandleFunc("PUT /subscriptions/node-name-template", s.saveNodeNameTemplate)
	m.HandleFunc("DELETE /subscriptions/node-name-template", s.saveNodeNameTemplate)
	m.HandleFunc("GET /subscriptions/template", func(w http.ResponseWriter, r *http.Request) {
		var yaml string
		err := s.DB.QueryRowContext(r.Context(), "SELECT yaml FROM subscription_templates WHERE id=1").Scan(&yaml)
		def := err == sql.ErrNoRows
		if def {
			yaml = defaultTemplate
			err = nil
		}
		result(w, map[string]any{"yaml": yaml, "isDefault": def}, err)
	})
	m.HandleFunc("PUT /subscriptions/template", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			YAML string `json:"yaml"`
		}](w, r)
		if !ok {
			return
		}
		if len(v.YAML) > 512<<10 || strings.TrimSpace(v.YAML) == "" {
			fail(w, ErrInput)
			return
		}
		_, err := s.DB.ExecContext(r.Context(), "INSERT INTO subscription_templates VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET yaml=excluded.yaml,updated_at=excluded.updated_at", v.YAML, s.Now().UnixMilli())
		done(w, err)
	})
	m.HandleFunc("DELETE /subscriptions/template", func(w http.ResponseWriter, r *http.Request) {
		_, err := s.DB.ExecContext(r.Context(), "DELETE FROM subscription_templates WHERE id=1")
		done(w, err)
	})
}
