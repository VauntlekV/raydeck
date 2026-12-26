package agent

import (
	"database/sql"
	"fmt"
	"raydeck/migrations"
)

// OpenManaged configures each connection, including pool replacements.
// Only the local managed agent uses WAL.
func OpenManaged(path string) (*sql.DB, error) {
	db, err := migrations.Open(path+"?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)", Files)
	if err != nil {
		return nil, err
	}
	var mode string
	var level int
	err = db.QueryRow("PRAGMA journal_mode").Scan(&mode)
	if err == nil {
		err = db.QueryRow("PRAGMA synchronous").Scan(&level)
	}
	if err == nil && (mode != "wal" || level != 2) {
		err = fmt.Errorf("managed ledger requires WAL and FULL sync, got %s/%d", mode, level)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}
