package admin

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	errBackupConfigCorrupt = errors.New("backup settings corrupt")
	errBackupBusy          = errors.New("backup busy")
	errBackupUnavailable   = errors.New("backup unavailable")
	backupName             = regexp.MustCompile(`^raydeck-backup-[0-9]{8}-[0-9]{6}Z(?:-[0-9]{2})?\.tar\.gz$`)
	backupTemp             = regexp.MustCompile(`^\.tmp-(snapshot-([0-9]{1,10}|[A-Z2-7]{26})|raydeck-backup-[A-Z2-7]{26}\.tar\.gz|[A-Z2-7]{26})$`)
	backupZone             = time.FixedZone("UTC+8", 8*3600)
)

type BackupSettings struct {
	Enabled        bool   `json:"enabled"`
	Interval       string `json:"interval"`
	Hour           int    `json:"hour"`
	Minute         int    `json:"minute"`
	Weekday        int    `json:"weekday"`
	MaxKeep        int    `json:"maxKeep"`
	IncludeAgentCA bool   `json:"includeAgentCA"`
}

func (c BackupSettings) valid() bool {
	return slices.Contains([]string{"6h", "12h", "daily", "weekly"}, c.Interval) &&
		c.Hour >= 0 && c.Hour < 24 && c.Minute >= 0 && c.Minute < 60 && c.Weekday >= 0 && c.Weekday < 7 && c.MaxKeep >= 1 && c.MaxKeep <= 50
}

type BackupStats struct {
	Members     int64 `json:"members"`
	Seats       int64 `json:"seats"`
	Nodes       int64 `json:"nodes"`
	Routes      int64 `json:"routes"`
	Assignments int64 `json:"assignments"`
}

type backupMetadata struct {
	CreatedAt     int64       `json:"createdAt"`
	Trigger       string      `json:"trigger"`
	Revision      string      `json:"revision"`
	SchemaVersion int         `json:"schemaVersion"`
	Includes      []string    `json:"includes"`
	Stats         BackupStats `json:"stats"`
}
type BackupItem struct {
	backupMetadata
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}
type backupFile struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}
type backupManifest struct {
	backupMetadata
	FormatVersion int          `json:"formatVersion"`
	Filename      string       `json:"filename"`
	Files         []backupFile `json:"files"`
}

type BackupManager struct {
	db                       *sql.DB
	root                     *os.Root
	dir, dirSource, revision string
	LocalDir                 string
	wake                     chan struct{}
	job                      sync.Mutex
	mu                       sync.Mutex
	running                  bool
	lastRunAt                int64
	lastError                string
}

func NewBackupManager(db *sql.DB, revision, dir string) (*BackupManager, error) {
	source := "env"
	if dir == "" {
		dir = "local/backups"
		source = "default"
	}
	if strings.ContainsRune(dir, 0) {
		return nil, ErrInput
	}
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if dir == filepath.Dir(dir) {
		return nil, ErrInput
	}
	b := &BackupManager{db: db, dir: dir, dirSource: source, revision: revision, LocalDir: "local", wake: make(chan struct{}, 1)}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	b.root, err = os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	if err = b.prepare(); err != nil {
		b.root.Close()
		return nil, err
	}
	return b, nil
}

func (b *BackupManager) Close() error { return b.root.Close() }

// Allow system aliases in parents, but never follow a replacement of the backup directory.
func checkDirectory(root *os.Root) error {
	info, err := os.Lstat(root.Name())
	if err != nil {
		return err
	}
	opened, err := root.Stat(".")
	if err != nil {
		return err
	}
	if !info.IsDir() || !os.SameFile(info, opened) {
		return ErrInput
	}
	return nil
}

func (b *BackupManager) prepare() error {
	if err := b.cleanTemps(); err != nil {
		return err
	}
	_, err := b.refresh(0, BackupItem{})
	return err
}

func (b *BackupManager) cleanTemps() error {
	if err := checkDirectory(b.root); err != nil {
		return err
	}
	dir, err := b.root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	if err = dir.Chmod(0700); err != nil {
		return err
	}
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if backupTemp.MatchString(e.Name()) && e.IsDir() == strings.HasPrefix(e.Name(), ".tmp-snapshot-") {
			if err := b.root.RemoveAll(e.Name()); err != nil {
				return err
			}
		}
	}
	return nil
}

func (b *BackupManager) settings(ctx context.Context) (BackupSettings, error) {
	defaults := BackupSettings{Enabled: true, Interval: "daily", Hour: 3, Minute: 30, MaxKeep: 10, IncludeAgentCA: true}
	var raw string
	err := b.db.QueryRowContext(ctx, "SELECT value FROM controller_settings WHERE key='backup_settings'").Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return defaults, nil
	}
	if err != nil {
		return BackupSettings{}, err
	}
	var cfg BackupSettings
	if json.Unmarshal([]byte(raw), &cfg) != nil || !cfg.valid() {
		return BackupSettings{Interval: "daily", Hour: 3, Minute: 30, MaxKeep: 10}, errBackupConfigCorrupt
	}
	return cfg, nil
}

func NextBackupTime(now time.Time, c BackupSettings) int64 {
	if !c.Enabled {
		return 0
	}
	now = now.In(backupZone)
	next := time.Date(now.Year(), now.Month(), now.Day(), c.Hour, c.Minute, 0, 0, backupZone)
	period := 24 * time.Hour
	switch c.Interval {
	case "weekly":
		next = next.AddDate(0, 0, (c.Weekday-int(now.Weekday())+7)%7)
		period = 7 * 24 * time.Hour
	case "6h", "12h":
		period = 6 * time.Hour
		if c.Interval == "12h" {
			period *= 2
		}
		next = next.Add(-24 * time.Hour)
	}
	for !next.After(now) {
		next = next.Add(period)
	}
	return next.UnixMilli()
}

func (b *BackupManager) Start(ctx context.Context) {
	go func() {
		for ctx.Err() == nil {
			cfg, err := b.settings(ctx)
			var timer *time.Timer
			var tick <-chan time.Time
			if err != nil {
				b.mu.Lock()
				b.lastError = err.Error()
				b.mu.Unlock()
				timer = time.NewTimer(time.Minute)
			} else if next := NextBackupTime(time.Now(), cfg); next != 0 {
				timer = time.NewTimer(time.Until(time.UnixMilli(next)))
			}
			if timer != nil {
				tick = timer.C
			}
			select {
			case <-ctx.Done():
			case <-b.wake:
			case <-tick:
				if err == nil {
					b.create(ctx, "scheduled")
				}
			}
			if timer != nil {
				timer.Stop()
			}
		}
	}()
}

func inspectBackup(ctx context.Context, path string, m *backupManifest) error {
	u := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&immutable=1&_pragma=trusted_schema(0)&_pragma=foreign_keys(1)"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return err
	}
	defer db.Close()
	var integrity string
	if err = db.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&integrity); err != nil {
		return err
	}
	if integrity != "ok" {
		return errors.New("backup integrity check failed")
	}
	var invalid bool
	if err = db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)").Scan(&invalid); err != nil {
		return err
	}
	if invalid {
		return errors.New("backup foreign key check failed")
	}
	if err = db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&m.SchemaVersion); err != nil {
		return err
	}
	s := &m.Stats
	return db.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM members),(SELECT count(*) FROM active_seats),
(SELECT count(*) FROM nodes),(SELECT count(*) FROM routes WHERE node_id IS NOT NULL),
(SELECT count(*) FROM current_assignments)`).Scan(&s.Members, &s.Seats, &s.Nodes, &s.Routes, &s.Assignments)
}

func regularFile(root *os.Root, path string) (*os.File, error) {
	info, err := root.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return nil, ErrInput
	}
	f, err := root.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		f.Close()
		return nil, ErrInput
	}
	return f, nil
}

func backupSources(local *os.Root) ([]string, error) {
	var paths []string
	info, err := local.Lstat("agent-ca")
	if err == nil {
		if !info.Mode().IsRegular() {
			return nil, ErrInput
		}
		if info.Size() > 0 {
			paths = append(paths, "agent-ca")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	info, err = local.Lstat("pki")
	if errors.Is(err, os.ErrNotExist) {
		return paths, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, ErrInput
	}
	entries, err := fs.ReadDir(local.FS(), "pki")
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if e.Type().IsRegular() {
			paths = append(paths, "pki/"+e.Name())
		}
	}
	return paths, nil
}

func (b *BackupManager) stageCertificates(ctx context.Context, stage string) ([]string, error) {
	local, err := os.OpenRoot(b.LocalDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer local.Close()
	if err = checkDirectory(local); err != nil {
		return nil, err
	}
	paths, err := backupSources(local)
	if err != nil {
		return nil, err
	}
	for _, p := range paths {
		dst := filepath.Join(stage, p)
		if err = b.root.MkdirAll(filepath.Dir(dst), 0700); err != nil {
			return nil, err
		}
		src, err := regularFile(local, p)
		if err != nil {
			return nil, err
		}
		err = writeBackupFile(b.root, dst, func(w io.Writer) error { _, err := io.Copy(w, backupReader{ctx, src}); return err })
		src.Close()
		if err != nil {
			return nil, err
		}
	}
	return paths, nil
}

type backupReader struct {
	ctx context.Context
	r   io.Reader
}

func (r backupReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func fileDigest(r io.Reader) (string, int64, error) {
	h := sha256.New()
	n, err := io.Copy(h, r)
	return hex.EncodeToString(h.Sum(nil)), n, err
}

func (b *BackupManager) vacuum(ctx context.Context, dest string) error {
	var path string
	if err := b.db.QueryRowContext(ctx, "SELECT file FROM pragma_database_list WHERE name='main'").Scan(&path); err != nil {
		return err
	}
	db := b.db
	if path != "" && path != ":memory:" {
		u := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&_pragma=busy_timeout(10000)"}
		var err error
		db, err = sql.Open("sqlite", u.String())
		if err != nil {
			return err
		}
		defer db.Close()
	}
	_, err := db.ExecContext(ctx, "VACUUM INTO ?", dest)
	return err
}

// Stage the small certificate files so the manifest describes exactly the bytes archived.
func (b *BackupManager) snapshot(ctx context.Context, stage string, include bool, m *backupManifest) error {
	dbName := filepath.Join(stage, "controller.db")
	dbPath := filepath.Join(b.dir, dbName)
	// SQLite accepts an empty target. Create it privately before handing the path to VACUUM.
	dbFile, err := b.root.OpenFile(dbName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if err = dbFile.Close(); err != nil {
		return err
	}
	if err := b.vacuum(ctx, dbPath); err != nil {
		return err
	}
	if err := inspectBackup(ctx, dbPath, m); err != nil {
		return err
	}
	m.Includes = []string{"controller.db"}
	if include {
		paths, err := b.stageCertificates(ctx, stage)
		if err != nil {
			return err
		}
		m.Includes = append(m.Includes, paths...)
	}
	for _, p := range m.Includes {
		f, err := regularFile(b.root, filepath.Join(stage, p))
		if err != nil {
			return err
		}
		sum, size, err := fileDigest(backupReader{ctx, f})
		f.Close()
		if err != nil {
			return err
		}
		m.Files = append(m.Files, backupFile{p, size, sum})
	}
	return nil
}

func writeBackupFile(root *os.Root, path string, write func(io.Writer) error) error {
	f, err := root.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if err = write(f); err == nil {
		err = f.Chmod(0600)
	}
	if err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
}

func (b *BackupManager) packBackup(ctx context.Context, w io.Writer, stage string, m backupManifest) error {
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	header := func(name string, size int64) error {
		return tw.WriteHeader(&tar.Header{Name: name, Size: size, Mode: 0600, ModTime: time.UnixMilli(m.CreatedAt)})
	}
	if err = header("manifest.json", int64(len(data))); err != nil {
		return err
	}
	if _, err = tw.Write(data); err != nil {
		return err
	}
	for _, entry := range m.Files {
		if err = ctx.Err(); err != nil {
			return err
		}
		if err = header(entry.Path, entry.Size); err != nil {
			return err
		}
		f, err := regularFile(b.root, filepath.Join(stage, entry.Path))
		if err != nil {
			return err
		}
		_, err = io.Copy(tw, backupReader{ctx, f})
		f.Close()
		if err != nil {
			return err
		}
	}
	if err = tw.Close(); err != nil {
		return err
	}
	return gz.Close()
}
func (b *BackupManager) nextName(now time.Time) (string, error) {
	base := now.UTC().Format("raydeck-backup-20060102-150405Z")
	entries, err := fs.ReadDir(b.root.FS(), ".")
	if err != nil {
		return "", err
	}
	// A lower suffix may have already been pruned in this same second.
	next := 0
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, base) || !backupName.MatchString(name) {
			continue
		}
		suffix := strings.TrimSuffix(strings.TrimPrefix(name, base), ".tar.gz")
		index, _ := strconv.Atoi(strings.TrimPrefix(suffix, "-"))
		next = max(next, index+1)
	}
	if next > 99 {
		return "", errBackupBusy
	}
	if next > 0 {
		base += fmt.Sprintf("-%02d", next)
	}
	return base + ".tar.gz", nil
}

func (b *BackupManager) create(ctx context.Context, trigger string) (item BackupItem, pruned int, err error) {
	if !b.job.TryLock() {
		return item, 0, errBackupBusy
	}
	defer b.job.Unlock()
	cfg, err := b.settings(ctx)
	if err == nil && trigger == "scheduled" && !cfg.Enabled {
		return item, 0, nil
	}
	now := time.Now()
	b.mu.Lock()
	b.running = true
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		b.running = false
		b.lastRunAt = now.UnixMilli()
		b.lastError = ""
		if err != nil {
			b.lastError = err.Error()
			if item.Name != "" {
				b.lastError = "backup saved, maintenance failed: " + b.lastError
			}
		}
	}()
	if err != nil {
		return item, 0, err
	}
	if err = b.cleanTemps(); err != nil {
		return item, 0, err
	}
	stage := ".tmp-snapshot-" + rand.Text()
	err = b.root.Mkdir(stage, 0700)
	if err != nil {
		return item, 0, err
	}
	defer b.root.RemoveAll(stage)
	name, err := b.nextName(now)
	if err != nil {
		return item, 0, err
	}
	m := backupManifest{FormatVersion: 1, Filename: name, backupMetadata: backupMetadata{CreatedAt: now.UnixMilli(), Trigger: trigger, Revision: b.revision}}
	if err = b.snapshot(ctx, stage, cfg.IncludeAgentCA, &m); err != nil {
		return item, 0, err
	}
	tmp := ".tmp-raydeck-backup-" + rand.Text() + ".tar.gz"
	defer b.root.Remove(tmp)
	h := sha256.New()
	err = writeBackupFile(b.root, tmp, func(w io.Writer) error { return b.packBackup(ctx, io.MultiWriter(w, h), stage, m) })
	if err != nil {
		return item, 0, err
	}
	info, err := b.root.Lstat(tmp)
	if err != nil {
		return item, 0, err
	}
	if err = ctx.Err(); err != nil {
		return item, 0, err
	}
	if err = b.root.Rename(tmp, name); err != nil {
		return item, 0, err
	}
	item = BackupItem{m.backupMetadata, name, info.Size(), hex.EncodeToString(h.Sum(nil))}
	pruned, err = b.refresh(cfg.MaxKeep, item)
	if err == nil {
		err = b.audit(name, "ok")
	}
	return item, pruned, err
}

func (b *BackupManager) audit(name, result string) error {
	_, err := b.db.Exec("INSERT INTO audit_events(at,action,target,version,result) VALUES(?,'backup',?,0,?)", time.Now().UnixMilli(), name, result)
	return err
}

func (b *BackupManager) names() ([]string, error) {
	entries, err := fs.ReadDir(b.root.FS(), ".")
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if backupName.MatchString(e.Name()) && e.Type().IsRegular() {
			names = append(names, e.Name())
		}
	}
	// Compare stems so -01 sorts after the unsuffixed archive.
	slices.SortFunc(names, func(a, b string) int {
		return strings.Compare(strings.TrimSuffix(b, ".tar.gz"), strings.TrimSuffix(a, ".tar.gz"))
	})
	return names, nil
}

func (b *BackupManager) sums() (map[string]string, error) {
	sums := make(map[string]string)
	f, err := regularFile(b.root, "SHA256SUMS")
	if errors.Is(err, os.ErrNotExist) {
		return sums, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	scan := bufio.NewScanner(f)
	for scan.Scan() {
		sum, name, ok := strings.Cut(scan.Text(), "  ")
		if ok && len(sum) == 64 && backupName.MatchString(name) {
			if _, err := hex.DecodeString(sum); err == nil {
				sums[name] = sum
			}
		}
	}
	return sums, scan.Err()
}

func (b *BackupManager) refresh(keep int, added BackupItem) (int, error) {
	items, err := b.items(added, keep == 0)
	if err != nil {
		return 0, err
	}
	var remove []string
	for keep > 0 && len(items) > keep {
		last := len(items) - 1
		// Never prune the just-created archive if the clock moved backwards.
		if items[last].Name == added.Name {
			last--
		}
		remove = append(remove, items[last].Name)
		items = slices.Delete(items, last, last+1)
	}
	return b.updateIndex(items, remove)
}

func (b *BackupManager) updateIndex(items []BackupItem, remove []string) (int, error) {
	const latest, checks = "latest.tar.gz", "SHA256SUMS"
	tmp := ".tmp-" + rand.Text()
	defer b.root.Remove(tmp)
	if len(items) == 0 {
		if err := b.root.Remove(latest); err != nil && !errors.Is(err, os.ErrNotExist) {
			return 0, err
		}
	} else if link, err := b.root.Readlink(latest); err != nil || link != items[0].Name {
		if err := b.root.Symlink(items[0].Name, tmp); err != nil {
			return 0, err
		}
		if err := b.root.Rename(tmp, latest); err != nil {
			return 0, err
		}
	}
	for i, name := range remove {
		if err := b.root.Remove(name); err != nil {
			return i, err
		}
	}
	if len(items) == 0 {
		err := b.root.Remove(checks)
		if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
		return len(remove), err
	}
	var lines strings.Builder
	for _, item := range items {
		fmt.Fprintf(&lines, "%s  %s\n", item.SHA256, item.Name)
	}
	if len(remove) == 0 {
		if f, err := regularFile(b.root, checks); err == nil {
			data, err := io.ReadAll(io.LimitReader(f, int64(lines.Len()+1)))
			f.Close()
			if err == nil && string(data) == lines.String() {
				return 0, nil
			}
		}
	}
	if err := writeBackupFile(b.root, tmp, func(w io.Writer) error { _, err := io.WriteString(w, lines.String()); return err }); err != nil {
		return len(remove), err
	}
	return len(remove), b.root.Rename(tmp, checks)
}

func (b *BackupManager) archive(name string) (*os.File, error) {
	if !backupName.MatchString(name) {
		return nil, ErrInput
	}
	f, err := regularFile(b.root, name)
	if errors.Is(err, os.ErrNotExist) {
		return nil, sql.ErrNoRows
	}
	return f, err
}

func (b *BackupManager) delete(name string) error {
	if !b.job.TryLock() {
		return errBackupBusy
	}
	defer b.job.Unlock()
	f, err := b.archive(name)
	if err != nil {
		return err
	}
	f.Close()
	items, err := b.items(BackupItem{}, false)
	if err != nil {
		return err
	}
	items = slices.DeleteFunc(items, func(item BackupItem) bool { return item.Name == name })
	if _, err = b.updateIndex(items, []string{name}); err != nil {
		return err
	}
	return b.audit(name, "deleted")
}

func readBackupItem(f *os.File, name, sum string) (BackupItem, error) {
	var item BackupItem
	info, err := f.Stat()
	if err != nil {
		return item, err
	}
	gz, err := gzip.NewReader(f)
	if err != nil {
		return item, err
	}
	defer gz.Close()
	gz.Multistream(false)
	tr := tar.NewReader(io.LimitReader(gz, (1<<20)+1536))
	hdr, err := tr.Next()
	if err != nil {
		return item, err
	}
	var m backupManifest
	if hdr.Name != "manifest.json" || hdr.Typeflag != tar.TypeReg || hdr.Size > 1<<20 {
		return item, errors.New("invalid backup manifest")
	}
	data, err := io.ReadAll(tr)
	if err != nil {
		return item, err
	}
	if json.Unmarshal(data, &m) != nil || m.FormatVersion != 1 || m.Filename != name || len(m.Includes) == 0 || m.Includes[0] != "controller.db" || len(m.Files) != len(m.Includes) {
		return item, errors.New("invalid backup manifest")
	}
	db, err := tr.Next()
	if err != nil {
		return item, err
	}
	if db.Typeflag != tar.TypeReg || db.Name != "controller.db" || db.Size <= 0 || db.Size != m.Files[0].Size {
		return item, errors.New("invalid backup manifest")
	}
	if sum == "" {
		sum, _, err = fileDigest(io.NewSectionReader(f, 0, info.Size()))
		if err != nil {
			return item, err
		}
	}
	return BackupItem{m.backupMetadata, name, info.Size(), sum}, nil
}

func (b *BackupManager) items(added BackupItem, verify bool) ([]BackupItem, error) {
	names, err := b.names()
	if err != nil {
		return nil, err
	}
	// Recompute digests at startup even if a stale index contains valid-looking hashes.
	var sums map[string]string
	if !verify {
		sums, err = b.sums()
		if err != nil {
			return nil, err
		}
	}
	items := make([]BackupItem, 0, len(names))
	for _, name := range names {
		if name == added.Name {
			items = append(items, added)
			continue
		}
		f, err := b.archive(name)
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, ErrInput) {
			continue
		}
		if err != nil {
			return nil, err
		}
		item, err := readBackupItem(f, name, sums[name])
		f.Close()
		if err != nil {
			var ioErr *os.PathError
			if errors.As(err, &ioErr) {
				return nil, err
			}
			continue
		}
		items = append(items, item)
	}
	return items, nil
}

func (b *BackupManager) list(w http.ResponseWriter, r *http.Request) {
	cfg, err := b.settings(r.Context())
	corrupt := errors.Is(err, errBackupConfigCorrupt)
	if err != nil && !corrupt {
		fail(w, err)
		return
	}
	items, err := b.items(BackupItem{}, false)
	if err != nil {
		fail(w, err)
		return
	}
	var total int64
	for _, item := range items {
		total += item.Size
	}
	ca, err := os.Lstat(filepath.Join(b.LocalDir, "agent-ca"))
	hasCA := err == nil && ca.Mode().IsRegular() && ca.Size() > 0
	b.mu.Lock()
	running, lastRun, lastError := b.running, b.lastRunAt, b.lastError
	b.mu.Unlock()
	if corrupt && lastError == "" {
		lastError = errBackupConfigCorrupt.Error()
	}
	respond(w, 200, map[string]any{"settingsCorrupt": corrupt, "dir": b.dir, "dirSource": b.dirSource, "running": running, "lastRunAt": lastRun, "lastError": lastError, "nextRunAt": NextBackupTime(time.Now(), cfg), "hasAgentCA": hasCA, "totalBytes": total, "settings": cfg, "items": items})
}

func (b *BackupManager) download(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	f, err := b.archive(name)
	if err != nil {
		fail(w, err)
		return
	}
	defer f.Close()
	deadline := time.Now().Add(time.Minute)
	http.NewResponseController(w).SetWriteDeadline(deadline)
	ctx, cancel := context.WithDeadline(r.Context(), deadline)
	defer cancel()
	sum, size, err := fileDigest(backupReader{ctx, f})
	if err != nil {
		fail(w, err)
		return
	}
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Backup-SHA256", sum)
	if _, err = io.CopyN(w, backupReader{ctx, io.NewSectionReader(f, 0, size)}, size); err != nil {
		panic(http.ErrAbortHandler)
	}
}

func (s Service) backupRoutes(mux *http.ServeMux) {
	b := s.Backups
	handle := func(pattern string, fn http.HandlerFunc) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if b == nil {
				fail(w, errBackupUnavailable)
				return
			}
			if err := checkDirectory(b.root); err != nil {
				fail(w, errBackupUnavailable)
				return
			}
			fn(w, r)
		})
	}
	handle("GET /backups", b.list)
	handle("GET /backups/{name}/download", b.download)
	handle("DELETE /backups/{name}", func(w http.ResponseWriter, r *http.Request) {
		done(w, b.delete(r.PathValue("name")))
	})
	handle("POST /backups", func(w http.ResponseWriter, r *http.Request) {
		http.NewResponseController(w).SetWriteDeadline(time.Now().Add(60 * time.Second))
		item, pruned, err := b.create(r.Context(), "manual")
		if err != nil && item.Name != "" {
			respond(w, 201, map[string]any{"item": item, "pruned": pruned, "warning": "backup_maintenance_failed"})
			return
		}
		if err != nil {
			fail(w, err)
			return
		}
		respond(w, 201, map[string]any{"item": item, "pruned": pruned})
	})
	handle("PUT /backups/settings", func(w http.ResponseWriter, r *http.Request) {
		cfg, ok := read[BackupSettings](w, r)
		if !ok {
			return
		}
		if !cfg.valid() {
			fail(w, ErrInput)
			return
		}
		data, err := json.Marshal(cfg)
		if err != nil {
			fail(w, err)
			return
		}
		err = s.write(r.Context(), func(tx *sql.Tx, now time.Time) error {
			if _, err := tx.Exec("INSERT INTO controller_settings VALUES('backup_settings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", string(data)); err != nil {
				return err
			}
			_, err := tx.Exec("INSERT INTO audit_events(at,action,target,version,result) VALUES(?,'settings','backup_settings',0,'saved')", now.UnixMilli())
			return err
		})
		if err != nil {
			fail(w, err)
			return
		}
		b.mu.Lock()
		if b.lastError == errBackupConfigCorrupt.Error() {
			b.lastError = ""
		}
		b.mu.Unlock()
		select {
		case b.wake <- struct{}{}:
		default:
		}
		respond(w, 200, map[string]any{"settings": cfg, "nextRunAt": NextBackupTime(time.Now(), cfg)})
	})
}
