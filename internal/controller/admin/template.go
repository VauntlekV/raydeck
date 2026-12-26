package admin

import (
	"database/sql"
	_ "embed"
	"net/http"
	"strings"
)

//go:embed mihomo.yaml
var defaultTemplate string

func (s Service) templateRoutes(m *http.ServeMux) {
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
