CREATE TABLE members (
    id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
    nickname TEXT NOT NULL CHECK (length(trim(nickname)) > 0)
) STRICT;

CREATE TABLE routes (
    id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
    group_id TEXT NOT NULL CHECK (length(trim(group_id)) > 0),
    node_id TEXT NOT NULL REFERENCES nodes(id),
    inbound_tag TEXT NOT NULL CHECK (length(trim(inbound_tag)) > 0),
    UNIQUE (node_id, inbound_tag),
    UNIQUE (id, group_id)
) STRICT;

CREATE TABLE seats (
    id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
    member_id TEXT NOT NULL REFERENCES members(id),
    group_id TEXT NOT NULL CHECK (length(trim(group_id)) > 0),
    quota_bytes INTEGER NOT NULL CHECK (quota_bytes > 0),
    ip_limit INTEGER CHECK (ip_limit > 0),
    manual_pause INTEGER NOT NULL DEFAULT 0 CHECK (manual_pause IN (0,1)),
    ip_block_until INTEGER,
    UNIQUE (member_id, group_id),
    UNIQUE (id, group_id)
) STRICT;

-- Only confirmed assignments belong here. A pending migration is a separate task.
CREATE TABLE assignments (
    id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
    seat_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    backup_route_id TEXT CHECK (backup_route_id <> route_id),
    exit_policy TEXT NOT NULL CHECK (length(trim(exit_policy)) > 0),
    started_at INTEGER NOT NULL,
    ended_at INTEGER CHECK (ended_at >= started_at),
    FOREIGN KEY (seat_id, group_id) REFERENCES seats(id, group_id),
    FOREIGN KEY (route_id, group_id) REFERENCES routes(id, group_id),
    FOREIGN KEY (backup_route_id, group_id) REFERENCES routes(id, group_id)
) STRICT;
CREATE UNIQUE INDEX one_current_assignment ON assignments(seat_id) WHERE ended_at IS NULL;
CREATE INDEX assignment_history ON assignments(seat_id, started_at);
CREATE VIEW current_assignments AS
    SELECT id, seat_id, route_id, exit_policy, started_at
    FROM assignments WHERE ended_at IS NULL;

CREATE TABLE terms (
    seat_id TEXT NOT NULL REFERENCES seats(id),
    opened_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > opened_at),
    PRIMARY KEY (seat_id, opened_at)
) STRICT;

CREATE TRIGGER term_insert BEFORE INSERT ON terms
WHEN EXISTS (SELECT 1 FROM terms WHERE seat_id = NEW.seat_id
    AND opened_at < NEW.expires_at AND expires_at > NEW.opened_at)
BEGIN
    SELECT RAISE(ABORT, 'overlapping terms');
END;
CREATE TRIGGER term_update BEFORE UPDATE ON terms
WHEN NEW.seat_id <> OLD.seat_id OR NEW.opened_at <> OLD.opened_at
    OR NEW.expires_at < OLD.expires_at
    OR EXISTS (SELECT 1 FROM terms WHERE seat_id = NEW.seat_id
        AND opened_at > OLD.opened_at AND opened_at < NEW.expires_at)
BEGIN
    SELECT RAISE(ABORT, 'invalid term extension');
END;

CREATE TABLE usage_periods (
    seat_id TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    starts_at INTEGER NOT NULL CHECK (starts_at >= opened_at),
    resets_at INTEGER NOT NULL CHECK (resets_at > starts_at),
    quota_bytes INTEGER NOT NULL CHECK (quota_bytes > 0),
    upload_bytes INTEGER NOT NULL DEFAULT 0 CHECK (upload_bytes >= 0),
    download_bytes INTEGER NOT NULL DEFAULT 0 CHECK (download_bytes >= 0),
    PRIMARY KEY (seat_id, starts_at),
    FOREIGN KEY (seat_id, opened_at) REFERENCES terms(seat_id, opened_at)
) STRICT;
