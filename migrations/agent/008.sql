CREATE TABLE inbound_specs(tag TEXT PRIMARY KEY, protocol TEXT NOT NULL DEFAULT 'vless', method TEXT NOT NULL DEFAULT '') STRICT;

CREATE TABLE new_grants (
    assignment TEXT PRIMARY KEY CHECK(length(trim(assignment)) > 0),
    version INTEGER NOT NULL CHECK(version > 0),
    opened INTEGER NOT NULL,
    expires INTEGER NOT NULL CHECK(expires = 0 OR expires > opened),
    quota INTEGER NOT NULL CHECK(quota >= 0),
    override_start INTEGER NOT NULL,
    override_bytes INTEGER NOT NULL CHECK(override_bytes >= -1),
    ip_limit INTEGER NOT NULL CHECK(ip_limit >= 0),
    paused INTEGER NOT NULL CHECK(paused IN (0,1)),
    blocked_until INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT INTO new_grants SELECT * FROM grants;
DROP TABLE grants;
ALTER TABLE new_grants RENAME TO grants;
