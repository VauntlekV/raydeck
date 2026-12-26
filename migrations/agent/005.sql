CREATE TABLE inbound_flows(tag TEXT PRIMARY KEY, flow TEXT NOT NULL CHECK(flow IN ('','xtls-rprx-vision'))) STRICT;
