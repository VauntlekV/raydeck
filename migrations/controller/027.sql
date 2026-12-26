CREATE TABLE public_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    public_origin TEXT NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;
