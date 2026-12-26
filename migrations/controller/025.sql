CREATE TABLE firewall_publishers (node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE);
CREATE TABLE node_firewall_status (
    node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    reported_at INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE node_firewall_takeovers (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    port INTEGER NOT NULL,
    protocol TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    rule TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    request_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (node_id, port, protocol)
);
