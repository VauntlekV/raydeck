CREATE TABLE agent_enrollment (
 node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
 ticket BLOB UNIQUE,
 expires INTEGER NOT NULL,
 fingerprint BLOB,
 CHECK ((ticket IS NULL) != (fingerprint IS NULL))
) STRICT;
