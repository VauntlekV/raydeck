CREATE TABLE member_meta (
 member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
 note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE node_meta (
 node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
 region TEXT NOT NULL DEFAULT '',
 role TEXT NOT NULL DEFAULT 'edge' CHECK(role IN ('edge','exit','both'))
) STRICT;
CREATE TABLE seat_meta (
 seat_id TEXT PRIMARY KEY REFERENCES seats(id) ON DELETE CASCADE,
 reset_day INTEGER CHECK(reset_day IS NULL OR reset_day BETWEEN 1 AND 31)
) STRICT;
CREATE TABLE owner_meta (
 id INTEGER PRIMARY KEY CHECK(id=1) REFERENCES console_owner(id) ON DELETE CASCADE,
 totp_enabled INTEGER NOT NULL DEFAULT 1 CHECK(totp_enabled IN (0,1)),
 updated_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE managed_exits (
 id TEXT PRIMARY KEY CHECK(length(trim(id))>0),
 node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
 name TEXT NOT NULL CHECK(length(trim(name))>0),
 tag TEXT NOT NULL UNIQUE CHECK(length(trim(tag))>0),
 protocol TEXT NOT NULL CHECK(protocol IN ('ss2022','vless','socks')),
 listen_port INTEGER NOT NULL CHECK(listen_port BETWEEN 1 AND 65535),
 address TEXT NOT NULL DEFAULT '', credential TEXT NOT NULL DEFAULT '',
 ip_strategy TEXT NOT NULL DEFAULT 'auto' CHECK(ip_strategy IN ('auto','ipv4_only','ipv6_only','ipv4_first','ipv6_first','warp')),
 allow_only_deployed_edges INTEGER NOT NULL DEFAULT 1 CHECK(allow_only_deployed_edges IN (0,1)),
 enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
 updated_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE outbound_meta (
 outbound_id TEXT PRIMARY KEY REFERENCES outbounds(id) ON DELETE CASCADE,
 source TEXT NOT NULL DEFAULT 'external' CHECK(source IN ('external','managed')),
 managed_exit_id TEXT UNIQUE REFERENCES managed_exits(id) ON DELETE CASCADE,
 sort_order INTEGER NOT NULL DEFAULT 0, credential TEXT NOT NULL DEFAULT ''
) STRICT;
-- Also clean up the generated outbound when its node is deleted by cascade.
CREATE TRIGGER delete_exit_outbound BEFORE DELETE ON managed_exits
BEGIN
 DELETE FROM outbounds WHERE id=(SELECT outbound_id FROM outbound_meta WHERE managed_exit_id=OLD.id);
END;
CREATE TABLE subscription_templates (
 id INTEGER PRIMARY KEY CHECK(id=1), yaml TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0
) STRICT;
