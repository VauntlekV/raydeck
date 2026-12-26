-- A retired route keeps historical foreign keys but can never receive new traffic.
ALTER TABLE routes ALTER COLUMN node_id DROP NOT NULL;
CREATE TABLE retired_routes (
 route TEXT PRIMARY KEY REFERENCES routes,
 node TEXT NOT NULL,
 retired_at INTEGER NOT NULL
) STRICT;
CREATE VIEW active_routes AS SELECT * FROM routes WHERE node_id IS NOT NULL;
CREATE VIEW connected_policies AS
 SELECT p.* FROM policies p JOIN active_routes r ON r.id=p.route_id;

CREATE TRIGGER prevent_retired_proposal BEFORE INSERT ON pending_assignments
WHEN EXISTS(SELECT 1 FROM routes WHERE node_id IS NULL AND id IN (NEW.route_id, NEW.backup_route_id))
BEGIN
 SELECT RAISE(ABORT,'retired route');
END;
CREATE TRIGGER prevent_retired_backup BEFORE UPDATE OF backup_route_id ON assignments
WHEN EXISTS(SELECT 1 FROM routes WHERE node_id IS NULL AND id=NEW.backup_route_id)
BEGIN
 SELECT RAISE(ABORT,'retired backup');
END;
