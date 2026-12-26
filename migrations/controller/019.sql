-- Preserve billing and final Agent reports independently of the live roster.
ALTER TABLE seats ALTER COLUMN member_id DROP NOT NULL;
CREATE VIEW active_seats AS SELECT * FROM seats WHERE member_id IS NOT NULL;
CREATE TABLE retired_seats (
 seat TEXT PRIMARY KEY REFERENCES seats,
 member TEXT NOT NULL,
 retired_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER audit_seat_retirement AFTER INSERT ON retired_seats
BEGIN
 INSERT INTO audit_events(at,action,target,version,result) VALUES(NEW.retired_at,'seat',NEW.seat,0,'deleted');
END;
CREATE TRIGGER audit_member_delete AFTER DELETE ON members
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'member',OLD.id,0,'deleted');
END;
