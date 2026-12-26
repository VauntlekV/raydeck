CREATE TABLE grants (
    assignment TEXT PRIMARY KEY CHECK(length(trim(assignment)) > 0),
    version INTEGER NOT NULL CHECK(version > 0),
    opened INTEGER NOT NULL,
    expires INTEGER NOT NULL CHECK(expires > opened),
    quota INTEGER NOT NULL CHECK(quota > 0),
    override_start INTEGER NOT NULL,
    override_bytes INTEGER NOT NULL CHECK(override_bytes >= 0),
    ip_limit INTEGER NOT NULL CHECK(ip_limit >= 0),
    paused INTEGER NOT NULL CHECK(paused IN (0,1)),
    blocked_until INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE counters (
    assignment TEXT PRIMARY KEY REFERENCES grants,
    sampled INTEGER NOT NULL,
    generation TEXT NOT NULL,
    upload INTEGER NOT NULL CHECK(upload >= 0),
    download INTEGER NOT NULL CHECK(download >= 0)
) STRICT;

CREATE TABLE totals (
    assignment TEXT NOT NULL REFERENCES grants,
    period INTEGER NOT NULL,
    upload INTEGER NOT NULL CHECK(upload >= 0),
    download INTEGER NOT NULL CHECK(download >= 0),
    sampled INTEGER NOT NULL,
    review INTEGER NOT NULL CHECK(review IN (0,1)),
    seq INTEGER NOT NULL CHECK(seq > 0),
    ack INTEGER NOT NULL DEFAULT 0 CHECK(ack BETWEEN 0 AND seq),
    PRIMARY KEY(assignment,period)
) STRICT;
CREATE INDEX pending_totals ON totals(assignment,period) WHERE seq > ack;

CREATE TABLE sources (
    assignment TEXT NOT NULL REFERENCES grants,
    address TEXT NOT NULL,
    seen INTEGER NOT NULL,
    PRIMARY KEY(assignment,address)
) STRICT;
