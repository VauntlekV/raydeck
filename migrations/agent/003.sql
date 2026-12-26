CREATE TABLE xray_bindings (
    assignment TEXT PRIMARY KEY REFERENCES grants(assignment),
    fingerprint BLOB NOT NULL CHECK(length(fingerprint) = 32)
) STRICT;
