package admin

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"slices"
	"time"

	"modernc.org/sqlite"
	"raydeck/internal/controller/seats"
)

func respond(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if value != nil {
		json.NewEncoder(w).Encode(value)
	}
}

var (
	errNodeBusy = errors.New("unfinished node tasks")
	nodeName    = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
)

func fail(w http.ResponseWriter, err error) {
	var dbErr *sqlite.Error
	var routeErr routeConflict
	var credentialErr invalidExitCredential
	status, code := 500, "internal"
	switch {
	case errors.As(err, &routeErr):
		status, code = 409, routeErr.Error()
	case errors.Is(err, errBackupConfigCorrupt):
		status, code = 409, "backup_settings_corrupt"
	case errors.Is(err, errBackupBusy):
		status, code = 409, "backup_busy"
	case errors.Is(err, errBackupUnavailable):
		status, code = 503, "backup_unavailable"
	case errors.Is(err, errNodeBusy):
		status, code = 409, "node_busy"
	case errors.Is(err, unsupportedAgentUpdate):
		status, code = 409, "agent_update_unsupported"
	case errors.Is(err, unsupportedUnlimited):
		status, code = 409, "unlimited_unsupported"
	case errors.Is(err, unsupportedFirewall):
		status, code = 409, "firewall_unsupported"
	case errors.Is(err, unsupportedSNIProbe):
		status, code = 409, "sni_probe_unsupported"
	case errors.Is(err, unsupportedTelemetry):
		status, code = 409, "telemetry_unsupported"
	case errors.Is(err, unsupportedCore):
		status, code = 409, "core_unsupported"
	case errors.As(err, &credentialErr):
		status, code = 409, credentialErr.Error()
	case errors.Is(err, unsupportedExit):
		status, code = 409, "exit_unsupported"
	case errors.Is(err, unsupportedDefaultOutbound):
		status, code = 409, "routing_default_outbound_unsupported"
	case errors.Is(err, unsupportedRouting):
		status, code = 409, "routing_unsupported"
	case errors.Is(err, ErrInput), errors.Is(err, seats.ErrDates):
		status, code = 400, "invalid_input"
	case errors.Is(err, sql.ErrNoRows):
		status, code = 404, "not_found"
	case errors.Is(err, ErrConflict), errors.Is(err, seats.ErrStale):
		status, code = 409, "stale"
	case errors.As(err, &dbErr) && dbErr.Code()&255 == 19:
		status, code = 409, "constraint"
	}
	respond(w, status, map[string]string{"error": code})
}

func read[T any](w http.ResponseWriter, r *http.Request) (T, bool) {
	return readInto(w, r, *new(T))
}

// Seed required numeric fields with an invalid value when zero grants unlimited access.
func readInto[T any](w http.ResponseWriter, r *http.Request, initial T) (T, bool) {
	v, status := decodeJSON(w, r, initial)
	switch status {
	case http.StatusUnsupportedMediaType:
		respond(w, status, map[string]string{"error": "json_required"})
	case http.StatusBadRequest:
		fail(w, ErrInput)
	}
	return v, status == 0
}

func decodeJSON[T any](w http.ResponseWriter, r *http.Request, initial T) (T, int) {
	input := &initial
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		return *new(T), http.StatusUnsupportedMediaType
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	d.DisallowUnknownFields()
	if d.Decode(&input) != nil || input == nil || d.Decode(new(any)) != io.EOF {
		return *new(T), http.StatusBadRequest
	}
	return *input, 0
}

func result(w http.ResponseWriter, v any, err error) {
	if err != nil {
		fail(w, err)
		return
	}
	respond(w, 200, v)
}

func created(w http.ResponseWriter, id string, err error) {
	if err != nil {
		fail(w, err)
		return
	}
	respond(w, 201, map[string]string{"id": id})
}

func done(w http.ResponseWriter, err error) {
	if err != nil {
		fail(w, err)
		return
	}
	w.WriteHeader(204)
}

type nickname struct {
	Note     *string `json:"note"`
	Nickname string  `json:"nickname"`
}

type pause struct {
	Paused *bool `json:"paused"`
}

// Handler is mounted only on the loopback management listener.
func (s Service) Handler() http.Handler {
	mux := http.NewServeMux()
	s.ownerRoutes(mux)
	s.templateRoutes(mux)
	s.exitRoutes(mux)
	s.publicationRoutes(mux)
	s.routingRoutes(mux)
	mux.HandleFunc("PUT /settings/agent-auto-update", s.setAgentAutoUpdate)
	mux.HandleFunc("POST /nodes/{id}/agent-update", s.queueAgentUpdate)
	mux.HandleFunc("POST /nodes/agent-update", s.queueAgentUpdate)
	mux.HandleFunc("GET /settings/carrier-trace-targets", s.getCarrierTargets)
	mux.HandleFunc("PUT /settings/carrier-trace-targets", s.putCarrierTargets)
	mux.HandleFunc("GET /carrier-routes", s.carrierRoutes)
	mux.HandleFunc("GET /nodes/{id}/sni-candidates", s.sniCandidates)
	mux.HandleFunc("POST /nodes/{id}/sni-candidates/probe", s.probeSNI)
	mux.HandleFunc("POST /nodes/{id}/firewall/takeover", s.takeoverFirewall)
	mux.HandleFunc("POST /nodes/{id}/carrier-routes/probe", s.probeCarrierRoutes)
	s.coreRoutes(mux)
	s.transferRoutes(mux)
	s.importRoutes(mux)
	s.accountingRoutes(mux)
	s.extraRoutes(mux)
	s.backupRoutes(mux)
	mux.HandleFunc("GET /monitor", s.monitor)
	mux.HandleFunc("GET /nodes/{id}/detail", s.nodeDetail)
	mux.HandleFunc("GET /stats/summary", s.summary)
	mux.HandleFunc("GET /stats/trend", s.trend)
	mux.HandleFunc("POST /nodes/{id}/invitation", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if s.Invite == nil {
			respond(w, 503, map[string]string{"error": "enrollment_disabled"})
			return
		}
		code, err := s.Invite(r.Context(), r.PathValue("id"))
		result(w, code, err)
	})
	mux.HandleFunc("POST /nodes", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			ID string `json:"id"`
			nodeMeta
		}](w, r)
		if !ok {
			return
		}
		if !nodeName.MatchString(v.ID) {
			fail(w, ErrInput)
			return
		}
		err := s.write(r.Context(), func(tx *sql.Tx, _ time.Time) error {
			if _, err := tx.ExecContext(r.Context(), "INSERT INTO nodes(id,major,minor,last_seen) VALUES(?,0,0,0)", v.ID); err != nil {
				return err
			}
			return v.save(r.Context(), tx, v.ID)
		})
		created(w, v.ID, err)
	})
	mux.HandleFunc("PATCH /nodes/{id}", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := read[struct {
			nodeMeta
			ID *string `json:"id"`
		}](w, r); ok {
			if v.ID != nil && !nodeName.MatchString(*v.ID) {
				fail(w, ErrInput)
				return
			}
			done(w, s.write(r.Context(), func(tx *sql.Tx, _ time.Time) error {
				id := r.PathValue("id")
				if v.ID != nil && *v.ID != id {
					if err := renameNode(r.Context(), tx, id, *v.ID); err != nil {
						return err
					}
					id = *v.ID
				}
				return v.save(r.Context(), tx, id)
			}))
		}
	})
	mux.HandleFunc("PUT /seats/{id}/reset-day", s.resetDay)
	mux.HandleFunc("DELETE /nodes/{id}", func(w http.ResponseWriter, r *http.Request) {
		ctx, id := r.Context(), r.PathValue("id")
		type links struct {
			Routes   []string `json:"routes"`
			Exits    []string `json:"exits"`
			Bindings []string `json:"bindings"`
			Settle   bool     `json:"settle"`
		}
		var confirmed links
		if r.ContentLength != 0 {
			var ok bool
			if confirmed, ok = read[links](w, r); !ok {
				return
			}
		}
		done(w, s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			if err := ExpireCoreJobs(ctx, tx, id, now); err != nil {
				return err
			}
			var busy bool
			if err := tx.QueryRowContext(ctx, `SELECT
 EXISTS(SELECT 1 FROM releases WHERE node=?1 AND state='pending') OR
 EXISTS(SELECT 1 FROM node_core_jobs WHERE node_id=?1 AND state IN ('pending','running'))
 FROM nodes WHERE id=?1 AND major>0`, id).Scan(&busy); err != nil {
				return err
			}
			if busy {
				return errNodeBusy
			}
			// Only detach the records shown in the confirmation dialog.
			for _, group := range []struct {
				sql string
				ids []string
			}{
				{"SELECT id FROM routes WHERE node_id=? ORDER BY id", confirmed.Routes},
				{"SELECT id FROM managed_exits WHERE node_id=? ORDER BY id", confirmed.Exits},
				{nodeBindings, confirmed.Bindings},
			} {
				current, err := query(ctx, tx, group.sql, scanString, id)
				if err != nil {
					return err
				}
				slices.Sort(group.ids)
				if !slices.Equal(current, group.ids) {
					return ErrConflict
				}
			}
			if err := retireRoutes(ctx, tx, id, now.UnixMilli(), confirmed.Settle); err != nil {
				return err
			}
			for _, q := range []string{
				"DELETE FROM managed_exits WHERE node_id=?",
				"DELETE FROM releases WHERE node=?",
				"DELETE FROM publishers WHERE node=?",
				"DELETE FROM managed_nodes WHERE node_id=?",
			} {
				if _, err := tx.ExecContext(ctx, q, id); err != nil {
					return err
				}
			}
			return changed(tx.ExecContext(ctx, "DELETE FROM nodes WHERE id=?", id))
		}))
	})
	mux.HandleFunc("DELETE /nodes/{id}/registration", func(w http.ResponseWriter, r *http.Request) {
		done(w, changed(s.DB.ExecContext(r.Context(), "DELETE FROM nodes WHERE id=? AND major=0 AND minor=0 AND last_seen=0", r.PathValue("id"))))
	})
	mux.HandleFunc("GET /members", func(w http.ResponseWriter, r *http.Request) {
		v, e := s.Members(r.Context())
		result(w, v, e)
	})
	mux.HandleFunc("POST /members", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := read[nickname](w, r); ok {
			id, e := s.addMember(r.Context(), v.Nickname, v.Note)
			created(w, id, e)
		}
	})
	mux.HandleFunc("PATCH /members/{id}", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := read[nickname](w, r); ok {
			done(w, s.rename(r.Context(), r.PathValue("id"), v.Nickname, v.Note))
		}
	})
	mux.HandleFunc("GET /routes", func(w http.ResponseWriter, r *http.Request) {
		v, e := s.Routes(r.Context())
		result(w, v, e)
	})
	mux.HandleFunc("POST /routes", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := read[NewRoute](w, r); ok {
			id, e := s.AddRoute(r.Context(), v)
			created(w, id, e)
		}
	})
	mux.HandleFunc("GET /seats", func(w http.ResponseWriter, r *http.Request) {
		v, e := s.Seats(r.Context(), r.URL.Query().Get("memberId"), "")
		result(w, v, e)
	})
	mux.HandleFunc("GET /seats/{id}", func(w http.ResponseWriter, r *http.Request) {
		v, e := s.Seats(r.Context(), "", r.PathValue("id"))
		if e != nil {
			fail(w, e)
			return
		}
		if len(v) == 0 {
			fail(w, sql.ErrNoRows)
			return
		}
		result(w, v[0], nil)
	})
	mux.HandleFunc("GET /seats/{id}/history", func(w http.ResponseWriter, r *http.Request) {
		v, err := s.history(r.Context(), r.PathValue("id"))
		result(w, v, err)
	})
	mux.HandleFunc("POST /seats", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := readInto(w, r, Opening{Quota: -1, Expires: -1}); ok {
			id, e := s.Open(r.Context(), v)
			created(w, id, e)
		}
	})
	mux.HandleFunc("POST /seats/{id}/renewals", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := readInto(w, r, Renewal{Expected: -1, Expires: -1}); ok {
			done(w, s.Renew(r.Context(), r.PathValue("id"), v))
		}
	})
	mux.HandleFunc("PUT /seats/{id}/pause", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := read[pause](w, r); ok {
			if v.Paused == nil {
				fail(w, ErrInput)
				return
			}
			done(w, s.Pause(r.Context(), r.PathValue("id"), *v.Paused))
		}
	})
	mux.HandleFunc("PUT /seats/{id}/quota", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := readInto(w, r, QuotaChange{Expected: -1, Quota: -1}); ok {
			done(w, s.Adjust(r.Context(), r.PathValue("id"), v))
		}
	})
	mux.HandleFunc("POST /seats/{id}/assignments", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := read[Proposal](w, r); ok {
			id, e := s.Propose(r.Context(), r.PathValue("id"), v)
			created(w, id, e)
		}
	})
	mux.HandleFunc("POST /proposals/{id}/simulate-confirm", func(w http.ResponseWriter, r *http.Request) {
		done(w, s.ConfirmLocal(r.Context(), r.PathValue("id")))
	})
	mux.HandleFunc("DELETE /proposals/{id}", func(w http.ResponseWriter, r *http.Request) {
		done(w, s.Cancel(r.Context(), r.PathValue("id")))
	})
	mux.HandleFunc("DELETE /assignments/{id}", func(w http.ResponseWriter, r *http.Request) {
		done(w, s.Revoke(r.Context(), r.PathValue("id")))
	})
	return s.relocateRoutes(mux)
}
