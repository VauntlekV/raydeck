CREATE TABLE inbound_removers(
 node TEXT PRIMARY KEY REFERENCES inbound_publishers ON DELETE CASCADE
) STRICT;
CREATE TABLE inbound_removals(
 node TEXT NOT NULL, version INTEGER NOT NULL, tag TEXT NOT NULL CHECK(length(tag)>0),
 PRIMARY KEY(node,version),
 FOREIGN KEY(node,version) REFERENCES releases(node,version) ON DELETE CASCADE
) STRICT;

-- A delayed removal must never delete a replacement route's listener.
CREATE TRIGGER reserve_removing_tag BEFORE INSERT ON routes
WHEN EXISTS(SELECT 1 FROM inbound_removals JOIN releases USING(node,version)
 WHERE node=NEW.node_id AND tag=NEW.inbound_tag AND state='pending')
BEGIN
 SELECT RAISE(ABORT,'inbound removal pending');
END;
