-- Keep active_seats and the assignment triggers that reference it during the swap.
PRAGMA legacy_alter_table=ON;
CREATE TABLE new_seats (
    id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
    member_id TEXT REFERENCES members(id),
    group_id TEXT NOT NULL CHECK (length(trim(group_id)) > 0),
    quota_bytes INTEGER NOT NULL CHECK (quota_bytes >= 0),
    ip_limit INTEGER CHECK (ip_limit > 0),
    manual_pause INTEGER NOT NULL DEFAULT 0 CHECK (manual_pause IN (0,1)),
    ip_block_until INTEGER,
    UNIQUE (id, group_id)
) STRICT;
INSERT INTO new_seats SELECT * FROM seats;
DROP TABLE seats;
ALTER TABLE new_seats RENAME TO seats;

CREATE INDEX seats_by_member_group ON seats(member_id, group_id) WHERE member_id IS NOT NULL;
CREATE TRIGGER audit_pause_update AFTER UPDATE ON seats
 WHEN NEW.manual_pause!=OLD.manual_pause
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'pause',NEW.id,0,CASE WHEN NEW.manual_pause THEN 'paused' ELSE 'resumed' END);
END;
PRAGMA legacy_alter_table=OFF;
CREATE TRIGGER check_seat_group BEFORE UPDATE OF group_id ON seats
WHEN EXISTS(SELECT 1 FROM assignments WHERE seat_id=NEW.id AND ended_at IS NULL AND group_id!=NEW.group_id)
BEGIN
 SELECT RAISE(ABORT,'active seat');
END;
CREATE TRIGGER audit_seat_move AFTER UPDATE OF member_id,group_id ON seats
WHEN NEW.member_id IS NOT NULL AND (NEW.member_id!=OLD.member_id OR NEW.group_id!=OLD.group_id)
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'seat',NEW.id,0,'moved');
END;
