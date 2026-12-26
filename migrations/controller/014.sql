CREATE TABLE core_publishers(node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE) STRICT;
CREATE TABLE node_core_status(
 node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
 reported_at INTEGER NOT NULL DEFAULT 0, payload_json TEXT NOT NULL DEFAULT '{}'
) STRICT;
CREATE TABLE node_core_jobs(
 id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
 action TEXT NOT NULL, params_json TEXT NOT NULL DEFAULT '{}',
 state TEXT NOT NULL DEFAULT 'pending', output_json TEXT NOT NULL DEFAULT '{}',
 error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX node_core_jobs_node ON node_core_jobs(node_id, created_at DESC);
CREATE TRIGGER audit_core_insert AFTER INSERT ON node_core_jobs
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(NEW.updated_at,'core',NEW.node_id,0,NEW.action || ':' || NEW.state);
END;
CREATE TRIGGER audit_core_update AFTER UPDATE ON node_core_jobs WHEN NEW.state != OLD.state
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(NEW.updated_at,'core',NEW.node_id,0,NEW.action || ':' || NEW.state);
END;
