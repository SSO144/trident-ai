-- TridentAI v0.5 — initial schema
-- Run this in Supabase SQL Editor (https://app.supabase.com → your project → SQL Editor → New query)
--
-- Creates 3 tables: users, conversations, messages
-- Row Level Security (RLS) is ENABLED — users can only see their own data
-- The service_role key bypasses RLS (used server-side only)

-- ─── users table ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email           TEXT UNIQUE NOT NULL,
  name            TEXT,
  picture_url     TEXT,
  first_seen      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen       TIMESTAMPTZ NOT NULL DEFAULT now(),
  total_requests  INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_users_email     ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_last_seen ON users(last_seen DESC);

-- ─── conversations table ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS conversations (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       TEXT NOT NULL DEFAULT 'New Chat',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user_id     ON conversations(user_id);
CREATE INDEX IF NOT EXISTS idx_conversations_updated_at  ON conversations(updated_at DESC);

-- ─── messages table ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS messages (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content         TEXT NOT NULL,
  agent           TEXT,
  tritos_mode     BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_messages_created_at      ON messages(created_at ASC);

-- ─── updated_at trigger for conversations ───────────────────────────────────
-- Auto-update updated_at whenever a conversation row is touched
CREATE OR REPLACE FUNCTION touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_conversations_touch ON conversations;
CREATE TRIGGER trg_conversations_touch
  BEFORE UPDATE ON conversations
  FOR EACH ROW
  EXECUTE FUNCTION touch_updated_at();

-- ─── Row Level Security ─────────────────────────────────────────────────────
-- Enable RLS on all tables. The service_role key (used server-side) bypasses
-- RLS entirely, so all our server-side queries work without restrictions.
-- If you ever want to use the anon key from the browser (not recommended),
-- you'd need additional policies.

ALTER TABLE users         ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages      ENABLE ROW LEVEL SECURITY;

-- No policies = no access via anon key. Only service_role can read/write.
-- This is intentional — all DB access goes through your Next.js API routes
-- using the service_role key, never from the browser.

-- ─── Done ───────────────────────────────────────────────────────────────────
-- After running this, your tables are ready. The app will automatically:
--   1. Create a user row on first Google login
--   2. Update last_seen + increment total_requests on every request
--   3. Save conversations + messages per user
--   4. Show all users in the /admin dashboard (only ADMIN_EMAIL can access)
