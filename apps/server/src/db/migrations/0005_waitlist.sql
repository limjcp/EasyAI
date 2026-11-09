-- 0005_waitlist.sql — invite-only waitlist requests (public website, Task 7).
--
-- Design notes:
--   * This table records interest only. It never creates users, API keys,
--     enrollment tokens, or invites.
--   * `(email, audience)` is unique so repeat submissions are deduplicated and
--     do not reveal whether an address was already present.
--   * `email` uses CITEXT so deduplication is case-insensitive, matching the
--     users table.
--   * No IP address or other request metadata is stored.

CREATE TABLE IF NOT EXISTS waitlist_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email CITEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('api','contributor','both')),
  tier TEXT,
  os TEXT,
  gpu TEXT,
  note TEXT,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','invited','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (email, audience)
);
CREATE INDEX IF NOT EXISTS waitlist_entries_status_created_idx
  ON waitlist_entries (status, created_at);
