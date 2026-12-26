package admin

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"reflect"
	"strings"
	"testing"
	"time"
)

func backupOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func backupService(t *testing.T) (Service, http.Handler) {
	t.Helper()
	now := time.Now()
	s, _ := extensionService(t, &now)
	root := t.TempDir()
	dir := filepath.Join(root, "backups")
	stale := filepath.Join(dir, ".tmp-snapshot-12345")
	backupOK(t, os.MkdirAll(stale, 0755))
	unrelated := filepath.Join(dir, ".tmp-abandoned")
	backupOK(t, os.Mkdir(unrelated, 0700))
	b, err := NewBackupManager(s.DB, "test", dir)
	backupOK(t, err)
	t.Cleanup(func() { backupOK(t, b.Close()) })
	if _, err = os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	_, err = os.Stat(unrelated)
	backupOK(t, err)
	b.LocalDir = root
	s.Backups = b
	return s, s.Handler()
}

func manualBackup(t *testing.T, h http.Handler, want int) BackupItem {
	t.Helper()
	var got struct {
		Item   BackupItem
		Pruned int
	}
	backupOK(t, json.Unmarshal([]byte(request(t, h, "POST", "/backups", "", 201)), &got))
	if got.Pruned != want || !backupName.MatchString(got.Item.Name) || got.Item.Trigger != "manual" || got.Item.Revision != "test" || got.Item.CreatedAt == 0 || got.Item.SchemaVersion == 0 {
		t.Fatal(got)
	}
	return got.Item
}

func checkCompanions(t *testing.T, b *BackupManager, items ...BackupItem) {
	t.Helper()
	latest := filepath.Join(b.dir, "latest.tar.gz")
	sums := filepath.Join(b.dir, "SHA256SUMS")
	if len(items) == 0 {
		for _, path := range []string{latest, sums} {
			if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatal(path, err)
			}
		}
		return
	}
	link, err := os.Readlink(latest)
	backupOK(t, err)
	if link != items[0].Name {
		t.Fatal(link)
	}
	var lines strings.Builder
	for _, item := range items {
		data, err := os.ReadFile(filepath.Join(b.dir, item.Name))
		backupOK(t, err)
		digest := fmt.Sprintf("%x", sha256.Sum256(data))
		if digest != item.SHA256 || int64(len(data)) != item.Size {
			t.Fatal(item)
		}
		fmt.Fprintf(&lines, "%s  %s\n", digest, item.Name)
	}
	data, err := os.ReadFile(sums)
	backupOK(t, err)
	if string(data) != lines.String() {
		t.Fatal(string(data))
	}
}

func TestBackupArchive(t *testing.T) {
	s, h := backupService(t)
	b := s.Backups
	_, err := s.AddMember(t.Context(), "member")
	backupOK(t, err)
	backupOK(t, os.MkdirAll(filepath.Join(b.LocalDir, "pki/nested"), 0700))
	for _, p := range []string{"agent-ca", "pki/key", "pki/nested/ignore"} {
		backupOK(t, os.WriteFile(filepath.Join(b.LocalDir, p), []byte(p), 0600))
	}
	backupOK(t, os.Symlink("key", filepath.Join(b.LocalDir, "pki/link")))
	item := manualBackup(t, h, 0)
	checkCompanions(t, b, item)
	for path, mode := range map[string]os.FileMode{"": 0700, item.Name: 0600, "SHA256SUMS": 0600} {
		info, err := os.Stat(filepath.Join(b.dir, path))
		backupOK(t, err)
		if info.Mode().Perm() != mode {
			t.Fatal(info)
		}
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/backups/"+item.Name+"/download", nil))
	data, err := os.ReadFile(filepath.Join(b.dir, item.Name))
	backupOK(t, err)
	if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), data) {
		t.Fatal(w.Code)
	}
	for key, want := range map[string]string{"Content-Disposition": `attachment; filename="` + item.Name + `"`, "Content-Type": "application/gzip", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Backup-SHA256": item.SHA256} {
		if w.Header().Get(key) != want {
			t.Fatal(key, w.Header())
		}
	}
	gz, err := gzip.NewReader(w.Body)
	backupOK(t, err)
	defer gz.Close()
	tr := tar.NewReader(gz)
	first, err := tr.Next()
	backupOK(t, err)
	if first.Name != "manifest.json" || first.Mode != 0600 {
		t.Fatal(first)
	}
	var m backupManifest
	backupOK(t, json.NewDecoder(tr).Decode(&m))
	if m.FormatVersion != 1 || m.Filename != item.Name || m.Stats.Members != 1 || !reflect.DeepEqual(m.backupMetadata, item.backupMetadata) || !reflect.DeepEqual(m.Includes, []string{"controller.db", "agent-ca", "pki/key"}) || len(m.Files) != 3 {
		t.Fatal(m)
	}
	for i, file := range m.Files {
		hdr, err := tr.Next()
		backupOK(t, err)
		raw, err := io.ReadAll(tr)
		backupOK(t, err)
		if hdr.Name != m.Includes[i] || hdr.Name != file.Path || hdr.Mode != 0600 || file.Size != int64(len(raw)) || fmt.Sprintf("%x", sha256.Sum256(raw)) != file.SHA256 {
			t.Fatal(file, hdr)
		}
		if i == 0 {
			path := filepath.Join(t.TempDir(), "copy.db")
			backupOK(t, os.WriteFile(path, raw, 0600))
			var verified backupManifest
			backupOK(t, inspectBackup(t.Context(), path, &verified))
			if verified.Stats != m.Stats || verified.SchemaVersion != m.SchemaVersion {
				t.Fatal(verified)
			}
		} else if string(raw) != file.Path {
			t.Fatal(file)
		}
	}
	if _, err = tr.Next(); err != io.EOF {
		t.Fatal(err)
	}
	var list struct {
		Dir, DirSource, LastError        string
		Running, HasAgentCA              bool
		LastRunAt, TotalBytes, NextRunAt int64
		Items                            []BackupItem
	}
	backupOK(t, json.Unmarshal([]byte(request(t, h, "GET", "/backups", "", 200)), &list))
	if list.Dir != b.dir || list.DirSource != "env" || list.Running || !list.HasAgentCA || list.LastRunAt == 0 || list.LastError != "" || list.NextRunAt == 0 || list.TotalBytes != item.Size || !reflect.DeepEqual(list.Items, []BackupItem{item}) {
		t.Fatal(list)
	}
	if !strings.Contains(request(t, h, "GET", "/system", "", 200), `"backupDir":"`+b.dir+`"`) {
		t.Fatal("missing backup directory")
	}
}

func TestBackupSameSecondAfterPrune(t *testing.T) {
	s, _ := backupService(t)
	b := s.Backups
	now := time.Date(2026, 12, 26, 16, 11, 52, 0, time.UTC)
	backupOK(t, os.WriteFile(filepath.Join(b.dir, "raydeck-backup-20261226-161152Z-02.tar.gz"), nil, 0600))
	name, err := b.nextName(now)
	backupOK(t, err)
	if name != "raydeck-backup-20261226-161152Z-03.tar.gz" {
		t.Fatal(name)
	}
}

func TestBackupRetention(t *testing.T) {
	s, h := backupService(t)
	b := s.Backups
	const body = `{"enabled":false,"interval":"weekly","hour":23,"minute":59,"weekday":6,"maxKeep":2,"includeAgentCA":false}`
	backupOK(t, os.WriteFile(filepath.Join(b.LocalDir, "agent-ca"), []byte("secret"), 0600))
	if !strings.Contains(request(t, h, "PUT", "/backups/settings", body, 200), `"nextRunAt":0`) {
		t.Fatal("schedule still active")
	}
	select {
	case <-b.wake:
	default:
		t.Fatal("missing schedule update")
	}
	cfg, err := b.settings(t.Context())
	backupOK(t, err)
	if cfg != (BackupSettings{Interval: "weekly", Hour: 23, Minute: 59, Weekday: 6, MaxKeep: 2}) {
		t.Fatal(cfg)
	}
	var items []BackupItem
	for i := 0; i < 4; i++ {
		item := manualBackup(t, h, min(1, i/2))
		if !reflect.DeepEqual(item.Includes, []string{"controller.db"}) {
			t.Fatal(item)
		}
		items = append(items, item)
	}
	names, err := b.names()
	backupOK(t, err)
	if !reflect.DeepEqual(names, []string{items[3].Name, items[2].Name}) {
		t.Fatal(names)
	}
	checkCompanions(t, b, items[3], items[2])
	request(t, h, "GET", "/backups/"+items[0].Name+"/download", "", 404)
	request(t, h, "DELETE", "/backups/"+items[3].Name, "", 204)
	checkCompanions(t, b, items[2])
	request(t, h, "DELETE", "/backups/"+items[2].Name, "", 204)
	request(t, h, "DELETE", "/backups/"+items[2].Name, "", 404)
	checkCompanions(t, b)
	if !strings.Contains(request(t, h, "GET", "/backups", "", 200), `"items":[]`) {
		t.Fatal("expected empty list")
	}
	var count int
	backupOK(t, s.DB.QueryRow(`SELECT count(*) FROM audit_events WHERE (action='backup' AND result IN ('ok','deleted')) OR (action='settings' AND target='backup_settings' AND result='saved')`).Scan(&count))
	if count != 7 {
		t.Fatal(count)
	}
}

func TestBackupValidation(t *testing.T) {
	s, h := backupService(t)
	b := s.Backups
	for _, extra := range []string{`"hour":-1`, `"hour":24`, `"weekday":7`, `"minute":60`, `"maxKeep":51`, `"maxKeep":0`, `"interval":"hourly"`, `"other":true`} {
		request(t, h, "PUT", "/backups/settings", `{"interval":"daily","maxKeep":1,`+extra+`}`, 400)
	}
	cfg, err := b.settings(t.Context())
	backupOK(t, err)
	if cfg != (BackupSettings{Enabled: true, Interval: "daily", Hour: 3, Minute: 30, MaxKeep: 10, IncludeAgentCA: true}) {
		t.Fatal(cfg)
	}
	item := manualBackup(t, h, 0)
	for _, raw := range []string{"broken", "null", "{}", `{"enabled":true,"includeAgentCA":true,"interval":"daily","maxKeep":0}`} {
		_, err = s.DB.Exec("INSERT OR REPLACE INTO controller_settings VALUES('backup_settings',?)", raw)
		backupOK(t, err)
		cfg, err = b.settings(t.Context())
		if !errors.Is(err, errBackupConfigCorrupt) || cfg.Enabled || cfg.IncludeAgentCA {
			t.Fatal(cfg, err)
		}
		var got struct {
			Settings        BackupSettings
			SettingsCorrupt bool
			LastError       string
			NextRunAt       int64
			Items           []BackupItem
		}
		backupOK(t, json.Unmarshal([]byte(request(t, h, "GET", "/backups", "", 200)), &got))
		if !got.SettingsCorrupt || got.Settings.Enabled || got.Settings.IncludeAgentCA || got.LastError == "" || got.NextRunAt != 0 || !reflect.DeepEqual(got.Items, []BackupItem{item}) {
			t.Fatal(got)
		}
		request(t, h, "POST", "/backups", "", 409)
		if _, _, err = b.create(t.Context(), "scheduled"); !errors.Is(err, errBackupConfigCorrupt) || b.lastError == "" {
			t.Fatal(err)
		}
		checkCompanions(t, b, item)
	}
	request(t, h, "GET", "/backups/"+item.Name+"/download", "", 200)
	request(t, h, "PUT", "/backups/settings", `{"interval":"daily","maxKeep":1}`, 200)
	if b.lastError != "" {
		t.Fatal(b.lastError)
	}
	name := "raydeck-backup-20261227-033000Z.tar.gz"
	backupOK(t, os.Symlink("../agent-ca", filepath.Join(b.dir, name)))
	for _, bad := range []string{name, "latest.tar.gz", "..%2F" + name, "%2Fetc%2Fpasswd", name + ".bak"} {
		request(t, h, "GET", "/backups/"+bad+"/download", "", 400)
		request(t, h, "DELETE", "/backups/"+bad, "", 400)
	}
	s.Backups = nil
	unavailable := s.Handler()
	for method, path := range map[string]string{"POST": "/backups", "GET": "/backups", "PUT": "/backups/settings", "DELETE": "/backups/" + name} {
		if !strings.Contains(request(t, unavailable, method, path, "", 503), "backup_unavailable") {
			t.Fatal(method)
		}
	}
	request(t, unavailable, "GET", "/backups/"+name+"/download", "", 503)
	b.job.Lock()
	defer b.job.Unlock()
	for method, path := range map[string]string{"POST": "/backups", "DELETE": "/backups/" + name} {
		if !strings.Contains(request(t, h, method, path, "", 409), "backup_busy") {
			t.Fatal(method)
		}
	}
}

func TestBackupSnapshotModes(t *testing.T) {
	for _, mode := range []string{"delete", "wal", "memory"} {
		t.Run(mode, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "source #1.db")
			if mode == "memory" {
				path = ":memory:"
			}
			db, err := migrations.Open(path, controller.Files)
			backupOK(t, err)
			defer db.Close()
			var actual string
			backupOK(t, db.QueryRow("PRAGMA journal_mode="+mode).Scan(&actual))
			if actual != mode {
				t.Fatal(actual)
			}
			_, err = db.Exec("INSERT INTO members VALUES('m','name')")
			backupOK(t, err)
			b := BackupManager{db: db}
			dest := filepath.Join(t.TempDir(), "snapshot.db")
			backupOK(t, b.vacuum(t.Context(), dest))
			var manifest backupManifest
			backupOK(t, inspectBackup(t.Context(), dest, &manifest))
			if manifest.Stats.Members != 1 {
				t.Fatal(manifest.Stats)
			}
		})
	}
}

func TestBackupStartupRepairsIndex(t *testing.T) {
	s, h := backupService(t)
	b := s.Backups
	first := manualBackup(t, h, 0)
	second := manualBackup(t, h, 0)
	for _, damage := range []string{"missing", "dangling", "incomplete", "stale", "wrong hash"} {
		switch damage {
		case "missing":
			backupOK(t, b.root.Remove("SHA256SUMS"))
			backupOK(t, b.root.Remove("latest.tar.gz"))
		case "dangling":
			backupOK(t, b.root.Remove("latest.tar.gz"))
			backupOK(t, b.root.Symlink("missing.tar.gz", "latest.tar.gz"))
		case "incomplete":
			backupOK(t, b.root.WriteFile("SHA256SUMS", []byte(first.SHA256+"  "+first.Name+"\n"), 0600))
		case "wrong hash":
			backupOK(t, b.root.WriteFile("SHA256SUMS", []byte(strings.Repeat("0", 64)+"  "+second.Name+"\n"+first.SHA256+"  "+first.Name+"\n"), 0600))
		case "stale":
			backupOK(t, b.root.Remove("latest.tar.gz"))
			backupOK(t, b.root.Symlink(first.Name, "latest.tar.gz"))
		}
		reopened, err := NewBackupManager(s.DB, "test", b.dir)
		backupOK(t, err)
		checkCompanions(t, reopened, second, first)
		backupOK(t, reopened.Close())
	}
}

func TestBackupMaintenanceFailure(t *testing.T) {
	s, h := backupService(t)
	b := s.Backups
	first := manualBackup(t, h, 0)
	backupOK(t, b.root.Remove("latest.tar.gz"))
	backupOK(t, b.root.Mkdir("latest.tar.gz", 0700))
	request(t, h, "PUT", "/backups/settings", `{"interval":"daily","maxKeep":1}`, 200)
	second := manualBackup(t, h, 0)
	if b.lastError == "" {
		t.Fatal("missing maintenance warning")
	}
	backupOK(t, b.root.Remove("latest.tar.gz"))
	backupOK(t, b.prepare())
	checkCompanions(t, b, second, first)
	_, err := s.DB.Exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(FAIL,'audit failed'); END`)
	backupOK(t, err)
	third := manualBackup(t, h, 2)
	if !strings.Contains(b.lastError, "backup saved") {
		t.Fatal(b.lastError)
	}
	checkCompanions(t, b, third)
}

func TestBackupCancellation(t *testing.T) {
	s, h := backupService(t)
	b := s.Backups
	item := manualBackup(t, h, 0)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequestWithContext(ctx, "GET", "/backups/"+item.Name+"/download", nil))
	if w.Code == 200 || w.Header().Get("Content-Disposition") != "" {
		t.Fatal(w.Code)
	}
	request(t, h, "PUT", "/backups/settings", `{"enabled":false,"interval":"daily","maxKeep":1}`, 200)
	last := b.lastRunAt
	got, _, err := b.create(t.Context(), "scheduled")
	backupOK(t, err)
	if got.Name != "" || last != b.lastRunAt {
		t.Fatal(got)
	}
	checkCompanions(t, b, item)
}

func TestBackupDirectoryIdentity(t *testing.T) {
	s, _ := backupService(t)
	root := t.TempDir()
	alias := filepath.Join(root, "alias")
	backupOK(t, os.Symlink(s.Backups.LocalDir, alias))
	b, err := NewBackupManager(s.DB, "test", filepath.Join(alias, "copies"))
	backupOK(t, err)
	defer b.Close()
	s.Backups = b
	h := s.Handler()
	item := manualBackup(t, h, 0)
	backupOK(t, os.Remove(alias))
	backupOK(t, os.Symlink(t.TempDir(), alias))
	backupOK(t, os.Mkdir(b.dir, 0755))
	request(t, h, "GET", "/backups/"+item.Name+"/download", "", 503)
	if _, _, err = b.create(t.Context(), "scheduled"); !errors.Is(err, ErrInput) {
		t.Fatal(err)
	}
}

func TestBackupInvalidArchives(t *testing.T) {
	s, h := backupService(t)
	b := s.Backups
	request(t, h, "PUT", "/backups/settings", `{"interval":"daily","maxKeep":1}`, 200)
	first := manualBackup(t, h, 0)
	bad := filepath.Join(b.dir, "raydeck-backup-20991231-235959Z.tar.gz")
	backupOK(t, os.WriteFile(bad, []byte("broken"), 0600))
	link := "raydeck-backup-20991231-235958Z.tar.gz"
	backupOK(t, os.Link(bad, filepath.Join(b.dir, link)))
	request(t, h, "GET", "/backups/"+link+"/download", "", 400)
	backupOK(t, os.Remove(filepath.Join(b.dir, link)))
	var got struct {
		Items      []BackupItem
		TotalBytes int64
	}
	backupOK(t, json.Unmarshal([]byte(request(t, h, "GET", "/backups", "", 200)), &got))
	if !reflect.DeepEqual(got.Items, []BackupItem{first}) || got.TotalBytes != first.Size {
		t.Fatal(got)
	}
	next := manualBackup(t, h, 1)
	checkCompanions(t, b, next)
	_, err := os.Stat(bad)
	backupOK(t, err)
}

func TestBackupFailure(t *testing.T) {
	s, h := backupService(t)
	b := s.Backups
	item := manualBackup(t, h, 0)
	link := filepath.Join(b.LocalDir, "agent-ca")
	backupOK(t, os.Symlink(b.dir, link))
	if _, err := NewBackupManager(s.DB, "", link); err == nil {
		t.Fatal("symlink directory accepted")
	}
	if _, err := NewBackupManager(s.DB, "", "bad\x00path"); err == nil {
		t.Fatal("NUL path accepted")
	}
	if _, _, err := b.create(t.Context(), "scheduled"); err == nil || b.lastError == "" || b.running {
		t.Fatal(err)
	}
	checkCompanions(t, b, item)
	backupOK(t, os.Remove(link))
	fresh, _, err := b.create(t.Context(), "scheduled")
	backupOK(t, err)
	if fresh.Trigger != "scheduled" || b.lastError != "" {
		t.Fatal(fresh, b.lastError)
	}
	checkCompanions(t, b, fresh, item)
}

func TestNextBackupTime(t *testing.T) {
	if NextBackupTime(time.Now(), BackupSettings{}) != 0 {
		t.Fatal("disabled")
	}
	for _, tc := range []struct {
		interval, now, want string
		hour                int
	}{
		{"daily", "2026-12-26T19:29:59Z", "2026-12-26T19:30:00Z", 3},
		{"daily", "2026-12-26T19:30:00Z", "2026-12-27T19:30:00Z", 3},
		{"weekly", "2026-12-26T19:30:00Z", "2027-01-02T19:30:00Z", 3},
		{"weekly", "2026-12-25T21:30:00Z", "2026-12-26T19:30:00Z", 3},
		{"6h", "2026-12-26T16:00:00Z", "2026-12-26T17:30:00Z", 19},
		{"6h", "2026-12-26T13:30:00Z", "2026-12-26T19:30:00Z", 3},
		{"12h", "2026-12-26T16:00:00Z", "2026-12-26T19:30:00Z", 15},
		{"12h", "2026-12-26T19:30:00Z", "2026-12-27T07:30:00Z", 3},
	} {
		now, err := time.Parse(time.RFC3339, tc.now)
		backupOK(t, err)
		got := NextBackupTime(now, BackupSettings{Enabled: true, Interval: tc.interval, Hour: tc.hour, Minute: 30})
		if value := time.UnixMilli(got).UTC().Format(time.RFC3339); value != tc.want {
			t.Fatal(tc, value)
		}
	}
}
