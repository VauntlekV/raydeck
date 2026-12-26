package controller

import (
	"database/sql"
	"embed"
	"fmt"
)

//go:embed *.sql
var scripts embed.FS

type schema struct{ embed.FS }

var Files = schema{scripts}

// BeforeMigration reconciles two shipped versions of 008. The owner branch
// created console_owner instead of adding transport columns to endpoints.
func (s schema) BeforeMigration(tx *sql.Tx, name string) error {
	if name != "010.sql" {
		return nil
	}
	var count int
	if err := tx.QueryRow(`SELECT count(*) FROM pragma_table_info('endpoints')
 WHERE name IN ('transport','client_flow','x_path','x_host','x_mode')`).Scan(&count); err != nil {
		return err
	}
	switch count {
	case 5:
		return nil
	case 0:
		script, err := s.ReadFile("008.sql")
		if err != nil {
			return err
		}
		_, err = tx.Exec(string(script))
		return err
	default:
		return fmt.Errorf("incomplete endpoint schema: %d transport columns", count)
	}
}
