CREATE TABLE outbounds (
 id TEXT PRIMARY KEY, tag TEXT NOT NULL UNIQUE, name TEXT NOT NULL, protocol TEXT NOT NULL,
 address TEXT NOT NULL DEFAULT '', port INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL,
 remark TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE routing_rules (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL,
 outbound_tag TEXT NOT NULL, domains_json TEXT NOT NULL DEFAULT '[]', ips_json TEXT NOT NULL DEFAULT '[]',
 ports TEXT NOT NULL DEFAULT '', network TEXT NOT NULL DEFAULT '', protocols_json TEXT NOT NULL DEFAULT '[]',
 inbound_tags_json TEXT NOT NULL DEFAULT '[]', remark TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE routing_publishers(node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE) STRICT;
CREATE TABLE routing_edits(
 node TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL, hash TEXT NOT NULL DEFAULT '',
 PRIMARY KEY(node,version), FOREIGN KEY(node,version) REFERENCES releases(node,version) ON DELETE CASCADE
) STRICT;
CREATE TABLE node_routing_status(
 node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, reported_at INTEGER NOT NULL DEFAULT 0,
 probe_requested_at INTEGER NOT NULL DEFAULT 0, applied_hash TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL DEFAULT '{}'
) STRICT;
CREATE TABLE outbound_nodes(
 outbound_id TEXT NOT NULL REFERENCES outbounds(id) ON DELETE CASCADE,
 node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
 PRIMARY KEY(outbound_id,node_id)
) STRICT;
CREATE TABLE routing_rule_nodes(
 rule_id TEXT NOT NULL REFERENCES routing_rules(id) ON DELETE CASCADE,
 node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
 PRIMARY KEY(rule_id,node_id)
) STRICT;
CREATE TABLE routing_rule_members(
 rule_id TEXT NOT NULL REFERENCES routing_rules(id) ON DELETE CASCADE,
 member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
 PRIMARY KEY(rule_id,member_id)
) STRICT;
CREATE TRIGGER protect_outbound BEFORE DELETE ON outbounds
WHEN EXISTS(SELECT 1 FROM routing_rules WHERE outbound_tag=OLD.tag)
BEGIN
 SELECT RAISE(ABORT,'outbound in use');
END;
-- 删除最后一个限定车友时，禁止规则自动扩大为全员。
CREATE TRIGGER protect_rule_scope BEFORE DELETE ON members
BEGIN
 UPDATE routing_rules SET enabled=0,updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
 WHERE id IN (SELECT rule_id FROM routing_rule_members WHERE member_id=OLD.id)
 AND NOT EXISTS(SELECT 1 FROM routing_rule_members WHERE rule_id=routing_rules.id AND member_id!=OLD.id);
END;
CREATE TRIGGER audit_outbound_insert AFTER INSERT ON outbounds
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'outbound',NEW.id,0,'saved');
END;
CREATE TRIGGER audit_outbound_update AFTER UPDATE ON outbounds
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'outbound',NEW.id,0,'saved');
END;
CREATE TRIGGER audit_outbound_delete AFTER DELETE ON outbounds
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'outbound',OLD.id,0,'deleted');
END;
CREATE TRIGGER audit_routing_insert AFTER INSERT ON routing_rules
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'routing',NEW.id,0,'saved');
END;
CREATE TRIGGER audit_routing_update AFTER UPDATE ON routing_rules
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'routing',NEW.id,0,'saved');
END;
CREATE TRIGGER audit_routing_delete AFTER DELETE ON routing_rules
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'routing',OLD.id,0,'deleted');
END;
