CREATE TABLE managed_nodes (
 node_id TEXT PRIMARY KEY REFERENCES nodes,
 ready INTEGER NOT NULL CHECK(ready IN (0,1))
) STRICT;

CREATE TABLE policies (
 assignment TEXT PRIMARY KEY,
 seat_id TEXT NOT NULL REFERENCES seats,
 route_id TEXT NOT NULL REFERENCES routes,
 exit_policy TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
 revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','failed','applied')),
 payload TEXT NOT NULL,
 last_sent INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX policies_by_seat ON policies(seat_id);

CREATE TABLE usage_watermarks (
 assignment TEXT NOT NULL REFERENCES policies,
 period INTEGER NOT NULL,
 seq INTEGER NOT NULL,
 upload INTEGER NOT NULL,
 download INTEGER NOT NULL,
 sampled INTEGER NOT NULL,
 review INTEGER NOT NULL CHECK(review IN (0,1)),
 PRIMARY KEY(assignment,period)
) STRICT;

-- Retain rejected observations even after a later valid cumulative update.
CREATE TABLE usage_anomalies (
 assignment TEXT NOT NULL,
 period INTEGER NOT NULL,
 seq INTEGER NOT NULL,
 upload INTEGER NOT NULL,
 download INTEGER NOT NULL,
 sampled INTEGER NOT NULL,
 PRIMARY KEY(assignment,period,seq),
 FOREIGN KEY(assignment,period) REFERENCES usage_watermarks(assignment,period)
) STRICT;
CREATE UNIQUE INDEX live_policy ON policies(seat_id) WHERE revoked=0;
