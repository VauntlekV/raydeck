CREATE TABLE managed_exits_state (
 id INTEGER PRIMARY KEY CHECK(id=1),
 inbound_tags TEXT NOT NULL DEFAULT '[]',
 outbound_tags TEXT NOT NULL DEFAULT '[]',
 applied_hash TEXT NOT NULL DEFAULT '',
 prev_domain_strategy TEXT
) STRICT;
