CREATE TABLE managed_routing(
 id INTEGER PRIMARY KEY CHECK(id=1), outbound_tags TEXT NOT NULL DEFAULT '[]', applied_hash TEXT NOT NULL DEFAULT ''
) STRICT;
