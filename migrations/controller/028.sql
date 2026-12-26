CREATE TABLE node_ips (
 node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
 public_ips_json TEXT NOT NULL DEFAULT '[]',
 local_ips_json TEXT NOT NULL DEFAULT '[]',
 updated_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE exit_publishers (node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE) STRICT;
CREATE TABLE firewall_whitelist_publishers (node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE) STRICT;
CREATE TABLE exit_edits (
 node TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
 version INTEGER NOT NULL,
 payload TEXT NOT NULL,
 hash TEXT NOT NULL,
 PRIMARY KEY (node, version),
 FOREIGN KEY (node,version) REFERENCES releases(node,version) ON DELETE CASCADE
) STRICT;
CREATE TABLE node_exit_status (
 node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
 applied_hash TEXT NOT NULL DEFAULT '',
 updated_at INTEGER NOT NULL DEFAULT 0
) STRICT;
ALTER TABLE managed_exits ADD COLUMN listen_ip TEXT NOT NULL DEFAULT '';
ALTER TABLE managed_exits ADD COLUMN outbound_ipv4 TEXT NOT NULL DEFAULT '';
ALTER TABLE managed_exits ADD COLUMN outbound_ipv6 TEXT NOT NULL DEFAULT '';
ALTER TABLE managed_exits ADD COLUMN whitelist_enabled INTEGER NOT NULL DEFAULT 1 CHECK(whitelist_enabled IN (0,1));
ALTER TABLE managed_exits ADD COLUMN whitelist_mode TEXT NOT NULL DEFAULT 'all_edges' CHECK(whitelist_mode IN ('all_edges','deployed_edges'));
ALTER TABLE managed_exits ADD COLUMN whitelist_extra_ips_json TEXT NOT NULL DEFAULT '[]';

UPDATE managed_exits SET whitelist_enabled=1, whitelist_mode='deployed_edges' WHERE allow_only_deployed_edges=1;
UPDATE managed_exits SET whitelist_enabled=0, whitelist_mode='all_edges' WHERE allow_only_deployed_edges=0;
