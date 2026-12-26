CREATE TABLE inbound_publishers(node TEXT PRIMARY KEY REFERENCES publishers ON DELETE CASCADE) STRICT;
CREATE TABLE inbound_edits(
 node TEXT NOT NULL, version INTEGER NOT NULL, route TEXT NOT NULL REFERENCES routes,
 payload TEXT NOT NULL, listen TEXT NOT NULL, server_port INTEGER NOT NULL, PRIMARY KEY(node,version),
 FOREIGN KEY(node,version) REFERENCES releases
) STRICT;
CREATE INDEX inbound_edits_route ON inbound_edits(route,version);
