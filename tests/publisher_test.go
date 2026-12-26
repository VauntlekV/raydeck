package tests

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestPublisherRollback(t *testing.T) {
	dir := t.TempDir()
	write := func(name, contents string) string {
		path := filepath.Join(dir, name)
		if e := os.WriteFile(path, []byte(contents), 0700); e != nil {
			t.Fatal(e)
		}
		return path
	}
	config := write("config.json", "initial")
	t.Setenv("RAYDECK_CONFIG_DIR", dir)
	t.Setenv("RAYDECK_XRAY_BIN", write("validate", "#!/bin/sh\ntest \"$(cat \"$4\")\" != invalid\n"))
	t.Setenv("RAYDECK_RELOAD", write("reload", "#!/bin/sh\ntest \"$(cat config.json)\" != broken\n"))
	run := func(version, candidate string, ok bool) {
		t.Helper()
		c := exec.Command("../deploy/publish-xray.sh", version)
		c.Stdin = strings.NewReader(candidate)
		if err := c.Run(); (err == nil) != ok {
			t.Fatalf("publish %s: %v", version, err)
		}
		data, e := os.ReadFile(config)
		if e != nil || string(data) != "valid" {
			t.Fatal("previous config lost")
		}
	}
	run("1", "valid", true)
	run("1", "valid", true)
	run("1", "conflict", false)
	run("2", "invalid", false)
	run("3", "broken", false)
	run("0", "obsolete", false)

	// Simulate an interrupted publish that left rollback.json on disk.
	write("rollback.json", "valid")
	write("config.json", "broken")
	failFlag := filepath.Join(dir, "fail-reload")
	write("reload", "#!/bin/sh\ntest ! -f \""+failFlag+"\" && test \"$(cat config.json)\" != broken\n")
	if err := os.WriteFile(failFlag, []byte("1"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("../deploy/publish-xray.sh", "recover").Run(); err == nil {
		t.Fatal("recover should fail while reload fails")
	}
	if _, err := os.Stat(filepath.Join(dir, "rollback.json")); err != nil {
		t.Fatal("rollback.json must be preserved on failed recovery")
	}
	if err := os.Remove(failFlag); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("../deploy/publish-xray.sh", "recover").Run(); err != nil {
		t.Fatalf("recover failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "rollback.json")); !os.IsNotExist(err) {
		t.Fatal("rollback.json should be removed after recovery")
	}
	if data, err := os.ReadFile(config); err != nil || string(data) != "valid" {
		t.Fatalf("config not restored: %q %v", string(data), err)
	}
}
