CREATE TABLE inbound_v2_publishers(node TEXT PRIMARY KEY REFERENCES inbound_publishers ON DELETE CASCADE) STRICT;
ALTER TABLE endpoints ADD COLUMN protocol TEXT NOT NULL DEFAULT 'vless';
ALTER TABLE endpoints ADD COLUMN vless_encryption TEXT NOT NULL DEFAULT '';
ALTER TABLE endpoints ADD COLUMN tls_cert_mode TEXT NOT NULL DEFAULT '';
ALTER TABLE endpoints ADD COLUMN tls_cert_file TEXT NOT NULL DEFAULT '';
ALTER TABLE endpoints ADD COLUMN tls_key_file TEXT NOT NULL DEFAULT '';
ALTER TABLE endpoints ADD COLUMN tls_insecure INTEGER NOT NULL DEFAULT 0;
ALTER TABLE endpoints ADD COLUMN grpc_service_name TEXT NOT NULL DEFAULT '';
ALTER TABLE endpoints ADD COLUMN grpc_authority TEXT NOT NULL DEFAULT '';
ALTER TABLE endpoints ADD COLUMN grpc_multi_mode INTEGER NOT NULL DEFAULT 0;
ALTER TABLE endpoints ADD COLUMN ss_method TEXT NOT NULL DEFAULT '';
ALTER TABLE endpoints ADD COLUMN ss_server_key TEXT NOT NULL DEFAULT '';
ALTER TABLE endpoints ADD COLUMN hy_obfs_password TEXT NOT NULL DEFAULT '';
ALTER TABLE endpoints ADD COLUMN hy_up_mbps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE endpoints ADD COLUMN hy_down_mbps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE endpoints ADD COLUMN hy_masq_url TEXT NOT NULL DEFAULT '';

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
    UNIQUE (member_id, group_id),
    UNIQUE (id, group_id)
) STRICT;
INSERT INTO new_seats SELECT * FROM seats;
DROP TABLE seats;
ALTER TABLE new_seats RENAME TO seats;

CREATE TABLE new_terms (
    seat_id TEXT NOT NULL REFERENCES seats(id),
    opened_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at = 0 OR expires_at > opened_at),
    PRIMARY KEY (seat_id, opened_at)
) STRICT;
INSERT INTO new_terms SELECT * FROM terms;
DROP TABLE terms;
ALTER TABLE new_terms RENAME TO terms;

CREATE TABLE new_usage_periods (
    seat_id TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    starts_at INTEGER NOT NULL CHECK (starts_at >= opened_at),
    resets_at INTEGER NOT NULL CHECK (resets_at > starts_at),
    quota_bytes INTEGER NOT NULL CHECK (quota_bytes >= 0),
    upload_bytes INTEGER NOT NULL DEFAULT 0 CHECK (upload_bytes >= 0),
    download_bytes INTEGER NOT NULL DEFAULT 0 CHECK (download_bytes >= 0),
    carried INTEGER NOT NULL DEFAULT 0 CHECK(carried>=0),
    PRIMARY KEY (seat_id, starts_at),
    FOREIGN KEY (seat_id, opened_at) REFERENCES terms(seat_id, opened_at)
) STRICT;
INSERT INTO new_usage_periods SELECT * FROM usage_periods;
DROP TABLE usage_periods;
ALTER TABLE new_usage_periods RENAME TO usage_periods;

CREATE TRIGGER term_insert BEFORE INSERT ON terms
WHEN EXISTS (SELECT 1 FROM terms WHERE seat_id = NEW.seat_id
    AND (NEW.expires_at = 0 OR opened_at < NEW.expires_at)
    AND (expires_at = 0 OR expires_at > NEW.opened_at))
BEGIN
    SELECT RAISE(ABORT, 'overlapping terms');
END;
CREATE TRIGGER term_update BEFORE UPDATE ON terms
WHEN NEW.seat_id <> OLD.seat_id OR NEW.opened_at <> OLD.opened_at
    OR (OLD.expires_at > 0 AND NEW.expires_at > 0 AND NEW.expires_at < OLD.expires_at)
    OR EXISTS (SELECT 1 FROM terms WHERE seat_id = NEW.seat_id
        AND opened_at > OLD.opened_at AND (NEW.expires_at = 0 OR opened_at < NEW.expires_at))
BEGIN
    SELECT RAISE(ABORT, 'invalid term extension');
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

CREATE TABLE unlimited_publishers (node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE) STRICT;
