CREATE INDEX policies_pending_by_route ON policies(route_id, last_sent, assignment) WHERE state!='applied';
