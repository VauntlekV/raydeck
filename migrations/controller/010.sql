CREATE TABLE IF NOT EXISTS console_owner (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    username TEXT NOT NULL,
    salt BLOB NOT NULL CHECK (length(salt) = 16),
    password_hash BLOB NOT NULL CHECK (length(password_hash) = 32),
    totp_secret BLOB NOT NULL CHECK (length(totp_secret) = 20),
    last_step INTEGER NOT NULL
) STRICT;
