-- The name a trashed copy had before it went into the trash. A copy of the same
-- name already waiting there makes the new one take a " (2)" on disk, and
-- restore puts it back under its own name. Empty for rows from before: the
-- name on disk is the name.
ALTER TABLE trash_files ADD COLUMN orig_name TEXT NOT NULL DEFAULT '';
