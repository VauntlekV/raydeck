CREATE TABLE access_links (
 member TEXT PRIMARY KEY REFERENCES members,
 subscription TEXT NOT NULL UNIQUE,
 lookup TEXT NOT NULL UNIQUE,
 fetched INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE endpoints (
 route TEXT PRIMARY KEY REFERENCES routes,
 host TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535),
 sni TEXT NOT NULL, public_key TEXT NOT NULL, short_id TEXT NOT NULL
) STRICT;
CREATE TABLE identities (
 assignment TEXT PRIMARY KEY REFERENCES policies,
 uuid TEXT NOT NULL UNIQUE, flow TEXT NOT NULL
) STRICT;
CREATE TABLE releases (
 node TEXT NOT NULL REFERENCES nodes,
 version INTEGER NOT NULL, body TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','applied','failed')),
 PRIMARY KEY(node,version)
) STRICT;
CREATE UNIQUE INDEX publishing ON releases(node) WHERE state='pending';
CREATE TABLE publishers(node TEXT PRIMARY KEY REFERENCES managed_nodes) STRICT;
