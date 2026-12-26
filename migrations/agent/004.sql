CREATE TABLE managed_clients (
 assignment TEXT PRIMARY KEY REFERENCES grants,
 uuid TEXT NOT NULL UNIQUE,
 port INTEGER NOT NULL,
 inbound TEXT NOT NULL,
 policy TEXT NOT NULL
) STRICT;

-- A cancellation may arrive before any valid local binding was created.
CREATE TABLE canceled_policies (
 assignment TEXT PRIMARY KEY,
 version INTEGER NOT NULL CHECK(version>0)
) STRICT;
