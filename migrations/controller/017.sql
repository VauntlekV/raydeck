-- 已删除的 ID 仅允许在机主重新登记后报到。
CREATE TABLE deleted_nodes(id TEXT PRIMARY KEY) STRICT;
DROP TRIGGER audit_node_delete;
CREATE TRIGGER audit_node_delete AFTER DELETE ON nodes
BEGIN
 INSERT OR IGNORE INTO deleted_nodes SELECT OLD.id WHERE OLD.major>0;
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'node',OLD.id,0,CASE WHEN OLD.major=0 THEN 'canceled' ELSE 'deleted' END);
END;
