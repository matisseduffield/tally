-- Tally's sync store (Cloudflare D1). A group's id is its secret link; ids
-- for members and entries come from the clients, so things made offline
-- keep their identity when they sync. Entries are kept as JSON as the page
-- wrote them (after validation); deleting one only marks it. Deleting a whole
-- group waits out a countdown in pending_deletes, then removes its members and
-- entries and blanks its row (name and currency ''), keeping only the id so
-- queued changes on phones can't bring it back.
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  currency TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  split TEXT -- the default split for new expenses, JSON {mode, parts}
);
-- Added after launch: ALTER TABLE groups ADD COLUMN split TEXT;
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  removed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  photo TEXT -- their picture: a 96px square JPEG as base64, or NULL
);
-- Added after launch: ALTER TABLE members ADD COLUMN photo TEXT;
CREATE INDEX IF NOT EXISTS members_group ON members (group_id);
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  data TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  v INTEGER NOT NULL DEFAULT 0 -- the group version that last wrote it
);
-- Added after launch: ALTER TABLE entries ADD COLUMN v INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS entries_group ON entries (group_id);
CREATE INDEX IF NOT EXISTS entries_group_v ON entries (group_id, v);
-- A group someone has asked to delete, and when that happens. Anyone with the
-- link can undo it until then. The index is for the daily cron.
CREATE TABLE IF NOT EXISTS pending_deletes (
  group_id TEXT PRIMARY KEY,
  purge_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_deletes_purge ON pending_deletes (purge_at);
-- A join code: four capital letters that lead to a group until they expire.
CREATE TABLE IF NOT EXISTS codes (
  code TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS codes_group ON codes (group_id);
-- Wrong guesses at a code in the last hour, by a stub of the asker's hashed address.
CREATE TABLE IF NOT EXISTS guesses (
  who TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  since INTEGER NOT NULL
);

-- Error reports from the app and the server (worker: "Error reports"). One row per distinct error.
CREATE TABLE IF NOT EXISTS oops (
  key TEXT PRIMARY KEY,        -- first 20 hex of SHA-256 of side, platform, version, message, top stack line
  side TEXT NOT NULL,          -- app | server
  platform TEXT NOT NULL,      -- ios | android | web | server
  version TEXT NOT NULL,
  place TEXT NOT NULL,         -- the page, with any group link blanked
  message TEXT NOT NULL,
  stack TEXT NOT NULL,
  count INTEGER NOT NULL,
  first_at INTEGER NOT NULL,   -- ms since 1970
  last_at INTEGER NOT NULL
) WITHOUT ROWID;
