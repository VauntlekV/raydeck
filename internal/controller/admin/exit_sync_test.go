package admin

import (
	"strings"
	"testing"
	"time"
)

func TestQueueExitRejectsLegacyCredentials(t *testing.T) {
	now := time.Now()
	s, _ := extensionService(t, &now)
	tx, err := s.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	_, err = tx.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,1);
 INSERT INTO exit_publishers VALUES('n');
 INSERT INTO managed_exits(id,node_id,name,tag,protocol,listen_port,credential) VALUES('e','n','test','legacy','socks',443,'')`)
	if err != nil {
		t.Fatal(err)
	}
	for _, credential := range []string{"", "private", "private:", ":private", "u:private\n"} {
		if _, err := tx.Exec("UPDATE managed_exits SET credential=?", credential); err != nil {
			t.Fatal(err)
		}
		_, err := queueExitSync(t.Context(), tx, "n", 0)
		if err == nil || !strings.Contains(err.Error(), "legacy") || !strings.Contains(err.Error(), "credential") || strings.Contains(err.Error(), "private") {
			t.Fatal("expected sanitized credential error")
		}
	}
}
