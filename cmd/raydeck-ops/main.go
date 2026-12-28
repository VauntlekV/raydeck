// raydeck-ops handles local files only. No service is started by this command.
package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"runtime/debug"
	"time"

	_ "modernc.org/sqlite"
	"raydeck/migrations/agent"
	"raydeck/migrations/controller"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run(args []string) error {
	if len(args) == 4 && args[0] == "stage" {
		return stage(args[1], args[2], args[3])
	}
	if len(args) == 4 && (args[1] == "controller" || args[1] == "agent") {
		switch args[0] {
		case "backup":
			return snapshot(args[1], args[2], args[3], false)
		case "restore":
			return snapshot(args[1], args[2], args[3], true)
		}
	}
	return errors.New("usage: raydeck-ops backup ROLE DB NEW_DIR | restore ROLE BACKUP_DIR NEW_DIR | stage CONTROLLER_DB NODE SNAPSHOT_DB")
}

func openFile(path, mode string) (*sql.DB, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return nil, errors.New("expected nonempty regular database")
	}
	u := url.URL{Scheme: "file", Path: path, RawQuery: mode + "&_pragma=trusted_schema(0)&_pragma=foreign_keys(1)&_pragma=busy_timeout(3000)"}
	db, err := sql.Open("sqlite", u.String())
	if err == nil {
		db.SetMaxOpenConns(1)
	}
	return db, err
}

func standalone(path string) (*sql.DB, error) {
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if _, err := os.Lstat(path + suffix); !os.IsNotExist(err) {
			return nil, errors.New("standalone snapshot required")
		}
	}
	return openFile(path, "mode=ro&immutable=1")
}

type manifest struct {
	Role, Revision, SHA256                                               string
	Schema                                                               int
	Created, Config, Upload, Download, Pending, LastSampled, Assignments int64
}

func validate(db *sql.DB, m *manifest) error {
	var files fs.FS = controller.Files
	q := `SELECT coalesce((SELECT max(version) FROM releases WHERE state='applied'),0),coalesce(sum(upload_bytes),0),coalesce(sum(download_bytes),0),
 (SELECT count(*) FROM policies p JOIN routes r ON r.id=p.route_id WHERE r.node_id IS NOT NULL AND p.state!='applied')+(SELECT count(*) FROM releases WHERE state='pending')+(SELECT count(*) FROM transfers WHERE state IN ('pending','revoking')),
 coalesce((SELECT max(sampled) FROM usage_watermarks),0),(SELECT count(*) FROM current_assignments) FROM usage_periods`
	if m.Role == "agent" {
		files = agent.Files
		q = `SELECT coalesce((SELECT max(version) FROM grants),0),coalesce(sum(upload),0),coalesce(sum(download),0),count(*) FILTER(WHERE seq>ack),coalesce(max(sampled),0),(SELECT count(*) FROM grants) FROM totals`
	}
	scripts, err := fs.Glob(files, "*.sql")
	if err != nil {
		return err
	}
	if err = db.QueryRow("PRAGMA user_version").Scan(&m.Schema); err != nil {
		return err
	}
	previous := m.Role == "controller" && (m.Schema >= 11 && m.Schema <= 13 || m.Schema >= 20 && m.Schema <= 31) || m.Role == "agent" && (m.Schema >= 5 && m.Schema <= 7)
	if m.Schema != len(scripts) && !previous {
		return errors.New("schema mismatch: use the matching raydeck-ops build")
	}
	var ok string
	if err = db.QueryRow("PRAGMA integrity_check").Scan(&ok); err != nil || ok != "ok" {
		return errors.New("integrity check failed")
	}
	var bad bool
	if err = db.QueryRow(`SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)`).Scan(&bad); err != nil || bad {
		return errors.New("foreign key check failed")
	}
	if m.Role == "controller" {
		if err = db.QueryRow(`SELECT EXISTS(SELECT seat_id FROM current_assignments GROUP BY seat_id HAVING count(*)>1)`).Scan(&bad); err != nil || bad {
			return errors.New("assignment check failed")
		}
	}
	return db.QueryRow(q).Scan(&m.Config, &m.Upload, &m.Download, &m.Pending, &m.LastSampled, &m.Assignments)
}
func digest(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}
func snapshot(role, source, dir string, restore bool) error {
	m := manifest{Role: role, Created: time.Now().UnixMilli(), Revision: "dev"}
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, s := range info.Settings {
			if s.Key == "vcs.revision" {
				m.Revision = s.Value
			}
		}
	}
	name := role + ".db"
	if restore {
		b, err := os.ReadFile(filepath.Join(source, "manifest.json"))
		if err != nil {
			return err
		}
		m = manifest{}
		if json.Unmarshal(b, &m) != nil || m.Role != role || m.Created <= 0 || m.Revision == "" {
			return errors.New("invalid backup manifest")
		}
		source = filepath.Join(source, name)
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	dest := filepath.Join(dir, name)
	meta := filepath.Join(dir, "manifest.json")
	complete := false
	defer func() {
		if !complete {
			os.Remove(meta)
			os.Remove(dest)
			os.Remove(dir)
		}
	}()
	if restore {
		in, err := os.Open(source)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		_, err = io.Copy(out, in)
		if err == nil {
			err = out.Sync()
		}
		closeErr := out.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	} else {
		db, err := openFile(source, "mode=ro")
		if err != nil {
			return err
		}
		defer db.Close()
		if _, err = db.Exec("VACUUM INTO ?", dest); err != nil {
			return err
		}
		if err = os.Chmod(dest, 0600); err != nil {
			return err
		}
	}
	actual := m
	hash, err := digest(dest)
	if err != nil {
		return err
	}
	actual.SHA256 = hash
	if restore && hash != m.SHA256 {
		return errors.New("backup checksum mismatch")
	}
	db, err := standalone(dest)
	if err != nil {
		return err
	}
	defer db.Close()
	if err = validate(db, &actual); err != nil {
		return err
	}
	if restore && m != actual {
		return errors.New("backup verification mismatch")
	}
	b, err := json.MarshalIndent(actual, "", "  ")
	if err != nil {
		return err
	}
	if err = os.WriteFile(meta, b, 0600); err != nil {
		return err
	}
	complete = true
	return nil
}
