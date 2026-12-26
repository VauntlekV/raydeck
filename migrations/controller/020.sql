-- Ended assignments retain the group at the time of allocation.
DROP TRIGGER audit_proposal_delete;
DROP VIEW current_assignments;
ALTER TABLE assignments RENAME TO previous_assignments;
CREATE TABLE assignments (
    id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
    seat_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    backup_route_id TEXT CHECK (backup_route_id <> route_id),
    exit_policy TEXT NOT NULL CHECK (length(trim(exit_policy)) > 0),
    started_at INTEGER NOT NULL,
    ended_at INTEGER CHECK (ended_at >= started_at),
    FOREIGN KEY (seat_id) REFERENCES seats(id),
    FOREIGN KEY (route_id) REFERENCES routes(id),
    FOREIGN KEY (backup_route_id) REFERENCES routes(id)
) STRICT;

INSERT INTO assignments SELECT * FROM previous_assignments ORDER BY rowid;
DROP TABLE previous_assignments;
CREATE UNIQUE INDEX one_current_assignment ON assignments(seat_id) WHERE ended_at IS NULL;
CREATE INDEX assignment_history ON assignments(seat_id, started_at);
CREATE VIEW current_assignments AS
    SELECT id, seat_id, route_id, exit_policy, started_at
    FROM assignments WHERE ended_at IS NULL;


CREATE TRIGGER audit_proposal_delete AFTER DELETE ON pending_assignments
 WHEN NOT EXISTS(SELECT 1 FROM assignments WHERE id=OLD.id)
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'proposal',OLD.id,0,'canceled');
END;
CREATE TRIGGER audit_assignment_insert AFTER INSERT ON assignments
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'assignment',NEW.id,0,CASE WHEN NEW.ended_at IS NULL THEN 'active' ELSE 'ended' END);
END;
CREATE TRIGGER audit_assignment_update AFTER UPDATE ON assignments
 WHEN NEW.ended_at IS NOT OLD.ended_at
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'assignment',NEW.id,0,CASE WHEN NEW.ended_at IS NULL THEN 'active' ELSE 'ended' END);
END;

CREATE TRIGGER check_current_insert BEFORE INSERT ON assignments
WHEN NEW.ended_at IS NULL AND (
 NOT EXISTS(SELECT 1 FROM active_seats WHERE id=NEW.seat_id AND group_id=NEW.group_id)
 OR NOT EXISTS(SELECT 1 FROM active_routes WHERE id=NEW.route_id AND group_id=NEW.group_id)
 OR (NEW.backup_route_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM active_routes WHERE id=NEW.backup_route_id AND group_id=NEW.group_id)))
BEGIN
 SELECT RAISE(ABORT,'invalid assignment');
END;
CREATE TRIGGER check_current_update BEFORE UPDATE ON assignments
WHEN NEW.ended_at IS NULL AND (
 NOT EXISTS(SELECT 1 FROM active_seats WHERE id=NEW.seat_id AND group_id=NEW.group_id)
 OR NOT EXISTS(SELECT 1 FROM active_routes WHERE id=NEW.route_id AND group_id=NEW.group_id)
 OR (NEW.backup_route_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM active_routes WHERE id=NEW.backup_route_id AND group_id=NEW.group_id)))
BEGIN
 SELECT RAISE(ABORT,'invalid assignment');
END;
CREATE TRIGGER check_seat_group BEFORE UPDATE OF group_id ON seats
WHEN EXISTS(SELECT 1 FROM assignments WHERE seat_id=NEW.id AND ended_at IS NULL AND group_id!=NEW.group_id)
BEGIN
 SELECT RAISE(ABORT,'active seat');
END;
CREATE TRIGGER check_route_group BEFORE UPDATE OF group_id ON routes
WHEN EXISTS(SELECT 1 FROM assignments WHERE NEW.id IN (route_id,backup_route_id) AND ended_at IS NULL AND group_id!=NEW.group_id)
BEGIN
 SELECT RAISE(ABORT,'active route');
END;

-- Keep delivery to the original machine until it is removed, even after a route edit.
CREATE TABLE retired_delivery(
 route TEXT PRIMARY KEY REFERENCES retired_routes ON DELETE CASCADE,
 node_id TEXT NOT NULL REFERENCES nodes ON DELETE CASCADE
) STRICT;
CREATE VIEW delivery_routes AS SELECT id,node_id FROM active_routes UNION ALL SELECT route,node_id FROM retired_delivery;
DROP VIEW connected_policies;
CREATE VIEW connected_policies AS SELECT p.* FROM policies p JOIN delivery_routes r ON r.id=p.route_id;

CREATE TABLE node_certificates(
 node_id TEXT PRIMARY KEY REFERENCES nodes ON DELETE CASCADE,
 cn TEXT NOT NULL UNIQUE
) STRICT;
CREATE TRIGGER reserve_cn BEFORE INSERT ON nodes
WHEN EXISTS(SELECT 1 FROM node_certificates WHERE cn=NEW.id)
BEGIN
 SELECT RAISE(ABORT,'reserved agent identity');
END;
CREATE TRIGGER reserve_renamed_cn BEFORE UPDATE OF id ON nodes
WHEN EXISTS(SELECT 1 FROM node_certificates WHERE cn=NEW.id)
BEGIN
 SELECT RAISE(ABORT,'reserved agent identity');
END;
CREATE TRIGGER retire_cn BEFORE DELETE ON nodes
BEGIN
 INSERT OR IGNORE INTO deleted_nodes SELECT cn FROM node_certificates WHERE node_id=OLD.id;
END;

CREATE TRIGGER audit_seat_move AFTER UPDATE OF member_id,group_id ON seats
WHEN NEW.member_id IS NOT NULL AND (NEW.member_id!=OLD.member_id OR NEW.group_id!=OLD.group_id)
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'seat',NEW.id,0,'moved');
END;
DROP TRIGGER protect_outbound;
CREATE TRIGGER detach_outbound BEFORE DELETE ON outbounds
BEGIN
 SELECT RAISE(ABORT,'builtin') WHERE OLD.tag IN ('direct','block');
 UPDATE routing_rules SET outbound_tag='block',updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
 WHERE outbound_tag=OLD.tag;
END;
