CREATE TABLE legacy_clients(
 id TEXT PRIMARY KEY, source TEXT NOT NULL, account TEXT NOT NULL, tags TEXT NOT NULL,
 credential_ref TEXT NOT NULL, subscription_ref TEXT NOT NULL,
 enabled INTEGER NOT NULL, quota INTEGER NOT NULL, expires INTEGER NOT NULL,
 upload INTEGER NOT NULL, download INTEGER NOT NULL, ip_limit INTEGER NOT NULL,
 external_links INTEGER NOT NULL, issue TEXT NOT NULL, seat TEXT UNIQUE REFERENCES seats, route TEXT REFERENCES routes,
 confirmed INTEGER, latest_upload INTEGER, latest_download INTEGER, UNIQUE(source,account)
) STRICT;
CREATE INDEX legacy_accounts ON legacy_clients(account);
CREATE INDEX legacy_credentials ON legacy_clients(credential_ref);
CREATE INDEX legacy_subscriptions ON legacy_clients(subscription_ref);
CREATE UNIQUE INDEX legacy_identity ON legacy_clients(credential_ref)
 WHERE seat IS NOT NULL AND credential_ref!='';

CREATE TABLE settlements(
 assignment TEXT NOT NULL, period INTEGER NOT NULL, seq INTEGER NOT NULL, anomalies INTEGER NOT NULL,
 upload INTEGER NOT NULL, download INTEGER NOT NULL, settled INTEGER NOT NULL,
 PRIMARY KEY(assignment,period,seq,anomalies),
 FOREIGN KEY(assignment,period) REFERENCES usage_watermarks
) STRICT;

CREATE TABLE audit_events(
 id INTEGER PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL,
 target TEXT NOT NULL, version INTEGER NOT NULL, result TEXT NOT NULL
) STRICT;
CREATE INDEX audit_target ON audit_events(target,id);
CREATE INDEX quota_history ON quota_changes(seat_id,starts_at,changed_at);
CREATE TRIGGER audit_node_insert AFTER INSERT ON nodes
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'node',NEW.id,0,CASE WHEN NEW.major=0 THEN 'waiting' ELSE 'registered' END);
END;
CREATE TRIGGER audit_node_delete AFTER DELETE ON nodes
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'node',OLD.id,0,'canceled');
END;
CREATE TRIGGER audit_node_update AFTER UPDATE ON nodes
 WHEN OLD.major=0 AND NEW.major>0
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'node',NEW.id,0,'registered');
END;
CREATE TRIGGER audit_enroll_insert AFTER INSERT ON agent_enrollment
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'enroll',NEW.node,0,'invited');
END;
CREATE TRIGGER audit_enroll_update AFTER UPDATE ON agent_enrollment
 WHEN NEW.ticket IS NOT OLD.ticket
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'enroll',NEW.node,0,CASE WHEN NEW.ticket IS NULL THEN 'enrolled' ELSE 'invited' END);
END;
CREATE TRIGGER audit_proposal_delete AFTER DELETE ON pending_assignments
 WHEN NOT EXISTS(SELECT 1 FROM assignments WHERE id=OLD.id)
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'proposal',OLD.id,0,'canceled');
END;
CREATE TRIGGER audit_policy_update AFTER UPDATE ON policies
 WHEN NEW.state!=OLD.state OR NEW.version!=OLD.version OR OLD.payload!=NEW.payload
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'policy',NEW.assignment,NEW.version,CASE WHEN NEW.revoked THEN 'revoke_' ELSE '' END || NEW.state);
END;
CREATE TRIGGER audit_release_insert AFTER INSERT ON releases
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'release',NEW.node,NEW.version,NEW.state);
END;
CREATE TRIGGER audit_release_update AFTER UPDATE ON releases
 WHEN NEW.state!=OLD.state
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'release',NEW.node,NEW.version,NEW.state);
END;
CREATE TRIGGER audit_transfer_insert AFTER INSERT ON transfers
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'transfer',NEW.request,0,NEW.state);
END;
CREATE TRIGGER audit_transfer_update AFTER UPDATE ON transfers
 WHEN NEW.state!=OLD.state
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'transfer',NEW.request,0,NEW.state);
END;
CREATE TRIGGER audit_member_insert AFTER INSERT ON members
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'member',NEW.id,0,'saved');
END;
CREATE TRIGGER audit_member_update AFTER UPDATE ON members
 WHEN NEW.nickname!=OLD.nickname
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'member',NEW.id,0,'saved');
END;
CREATE TRIGGER audit_route_insert AFTER INSERT ON routes
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'route',NEW.id,0,'created');
END;
CREATE TRIGGER audit_term_insert AFTER INSERT ON terms
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'term',NEW.seat_id,NEW.expires_at,'saved');
END;
CREATE TRIGGER audit_term_update AFTER UPDATE ON terms
 WHEN NEW.expires_at!=OLD.expires_at
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'term',NEW.seat_id,NEW.expires_at,'saved');
END;
CREATE TRIGGER audit_pause_update AFTER UPDATE ON seats
 WHEN NEW.manual_pause!=OLD.manual_pause
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'pause',NEW.id,0,CASE WHEN NEW.manual_pause THEN 'paused' ELSE 'resumed' END);
END;
CREATE TRIGGER audit_quota_insert AFTER INSERT ON quota_changes
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'quota',NEW.seat_id,NEW.id,'adjusted');
END;
CREATE TRIGGER audit_import_insert AFTER INSERT ON legacy_clients
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'import',NEW.id,0,CASE WHEN NEW.seat IS NULL THEN 'staged' ELSE 'confirmed' END);
END;
CREATE TRIGGER audit_import_update AFTER UPDATE ON legacy_clients
 WHEN NEW.seat IS NOT OLD.seat
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'import',NEW.id,0,CASE WHEN NEW.seat IS NULL THEN 'staged' ELSE 'confirmed' END);
END;
CREATE TRIGGER audit_settle_insert AFTER INSERT ON settlements
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'settle',NEW.assignment,NEW.seq,'settled');
END;
CREATE TRIGGER audit_links_insert AFTER INSERT ON access_links
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'links',NEW.member,0,'saved');
END;
CREATE TRIGGER audit_links_update AFTER UPDATE ON access_links
 WHEN NEW.subscription!=OLD.subscription OR NEW.lookup!=OLD.lookup
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'links',NEW.member,0,'saved');
END;
CREATE TRIGGER audit_proposal_insert AFTER INSERT ON pending_assignments
BEGIN
 INSERT INTO audit_events(at,action,target,version,result)
 VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'proposal',NEW.id,0,'created');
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
