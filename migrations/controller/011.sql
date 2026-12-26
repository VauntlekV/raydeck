CREATE TABLE release_errors (
 node TEXT NOT NULL,
 version INTEGER NOT NULL,
 reason TEXT NOT NULL,
 PRIMARY KEY(node,version),
 FOREIGN KEY(node,version) REFERENCES releases(node,version) ON DELETE CASCADE
) STRICT;
