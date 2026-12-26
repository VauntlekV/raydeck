-- A proposal cannot become visible through current_assignments before confirmation.
CREATE TABLE pending_assignments (
    id TEXT PRIMARY KEY,
    seat_id TEXT NOT NULL UNIQUE,
    group_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    backup_route_id TEXT CHECK (backup_route_id <> route_id),
    exit_policy TEXT NOT NULL CHECK (length(trim(exit_policy)) > 0),
    created_at INTEGER NOT NULL,
    FOREIGN KEY (seat_id, group_id) REFERENCES seats(id, group_id),
    FOREIGN KEY (route_id, group_id) REFERENCES routes(id, group_id),
    FOREIGN KEY (backup_route_id, group_id) REFERENCES routes(id, group_id)
) STRICT;

CREATE TABLE quota_changes (
    id INTEGER PRIMARY KEY,
    seat_id TEXT NOT NULL,
    starts_at INTEGER NOT NULL,
    changed_at INTEGER NOT NULL,
    previous_bytes INTEGER NOT NULL,
    new_bytes INTEGER NOT NULL,
    FOREIGN KEY (seat_id, starts_at) REFERENCES usage_periods(seat_id, starts_at)
) STRICT;
