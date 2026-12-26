package admin

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"os"
	"strings"
	"syscall"
	"time"
)

const setupFile = "local/setup.token"

// Read on each attempt so an offline reset also revokes pending setup cookies.
func SetupToken() string {
	f, err := os.Open(setupFile)
	if err != nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || time.Since(info.ModTime()) >= 24*time.Hour {
		return ""
	}
	b := make([]byte, 128)
	n, err := f.Read(b)
	if err != nil || n == len(b) {
		return ""
	}
	token := strings.TrimSpace(string(b[:n]))
	if len(token) < 26 {
		return ""
	}
	return token
}

func clearSetup() error {
	if err := os.Remove(setupFile); !os.IsNotExist(err) {
		return err
	}
	return nil
}

// Lock a stable inode: setup.token itself is replaced on every reset.
// Closing the descriptor releases the lock across processes.
func lockSetup() (*os.File, error) {
	f, err := os.OpenFile("local/setup.lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func PrepareSetup(db *sql.DB, reset bool) (string, error) {
	lock, err := lockSetup()
	if err != nil {
		return "", err
	}
	defer lock.Close()
	ready, err := initialized(db)
	if err != nil {
		return "", err
	}
	if ready {
		if err = clearSetup(); err != nil {
			return "", err
		}
		if reset {
			return "", errors.New("管理员已初始化")
		}
		return "", nil
	}
	if token := SetupToken(); !reset && token != "" {
		return token, nil
	}
	token := rand.Text()
	f, err := os.CreateTemp("local", ".setup-")
	if err != nil {
		return "", err
	}
	defer os.Remove(f.Name())
	_, err = f.WriteString(token + "\n")
	closeErr := f.Close()
	if err != nil {
		return "", err
	}
	if closeErr != nil {
		return "", closeErr
	}
	return token, os.Rename(f.Name(), setupFile)
}
