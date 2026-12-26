CREATE TABLE node_carrier_routes (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  probed_at INTEGER NOT NULL DEFAULT 0,
  probe_requested_at INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL DEFAULT '{}'
);
