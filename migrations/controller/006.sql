ALTER TABLE policies ADD COLUMN staged INTEGER NOT NULL DEFAULT 0 CHECK(staged IN (0,1));
DROP INDEX live_policy;
CREATE UNIQUE INDEX live_policy ON policies(seat_id,staged) WHERE revoked=0;
ALTER TABLE usage_periods ADD COLUMN carried INTEGER NOT NULL DEFAULT 0 CHECK(carried>=0);

CREATE TABLE transfers (
 request TEXT PRIMARY KEY,
 source TEXT NOT NULL REFERENCES policies,
 target TEXT NOT NULL UNIQUE REFERENCES policies,
 period INTEGER NOT NULL,
 baseline INTEGER NOT NULL,
 created INTEGER NOT NULL,
 switched INTEGER,
 settled INTEGER,
 state TEXT NOT NULL CHECK(state IN ('pending','failed','canceled','revoking','settled','lost'))
) STRICT;
CREATE UNIQUE INDEX moving ON transfers(source) WHERE state='pending';
CREATE TABLE refresh_requests(assignment TEXT PRIMARY KEY REFERENCES policies) STRICT;
-- Upgrade existing grants without rotating their locally generated identities.
INSERT INTO refresh_requests SELECT assignment FROM policies WHERE revoked=0 AND state='applied';
