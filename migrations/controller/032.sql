ALTER TABLE node_meta ADD COLUMN default_outbound TEXT NOT NULL DEFAULT 'direct';

DROP TRIGGER detach_outbound;
CREATE TRIGGER detach_outbound BEFORE DELETE ON outbounds
BEGIN
 SELECT RAISE(ABORT,'builtin') WHERE OLD.tag IN ('direct','block');
 UPDATE routing_rules SET outbound_tag='block',updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
 WHERE outbound_tag=OLD.tag;
 UPDATE node_meta SET default_outbound='block' WHERE default_outbound=OLD.tag;
END;

CREATE TABLE routing_default_outbound_publishers(node TEXT PRIMARY KEY REFERENCES routing_publishers ON DELETE CASCADE) STRICT;
