-- Tables the harness keeps its own state in. Plain Postgres, safe to re-run.
--   psql "$STORE_DATABASE_URL" -f store/schema.sql
--
-- user_id is whatever id your auth adapter returns, stored as text.
-- Row ownership is enforced by the harness (src/lib/store/schema.ts), so the
-- role in STORE_DATABASE_URL needs read and write on these tables only.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Chat history.
CREATE TABLE IF NOT EXISTS chat_sessions (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             text        NOT NULL,
  title               text        NOT NULL DEFAULT 'New Chat',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_sessions_user_updated_idx
  ON chat_sessions (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid        NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role       text        NOT NULL CHECK (role IN ('user', 'assistant')),
  content    text        NOT NULL,
  sources    jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_messages_session_created_idx
  ON chat_messages (session_id, created_at);

-- User-written skills.
CREATE TABLE IF NOT EXISTS skills (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     text        NOT NULL,
  author_name text        NOT NULL,
  name        text        NOT NULL,
  description text        NOT NULL,
  body        text        NOT NULL,
  reference   text,
  is_shared   boolean     NOT NULL DEFAULT false,
  is_enabled  boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS skills_user_created_idx ON skills (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS skills_shared_enabled_idx ON skills (is_shared, is_enabled, created_at DESC);

CREATE TABLE IF NOT EXISTS skill_activations (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    text        NOT NULL,
  skill_id   uuid        NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, skill_id)
);

-- Product events.
CREATE TABLE IF NOT EXISTS events (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    text,
  event      text        NOT NULL,
  properties jsonb       NOT NULL DEFAULT '{}',
  session_id uuid        REFERENCES chat_sessions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS events_event_created_idx ON events (event, created_at DESC);
CREATE INDEX IF NOT EXISTS events_user_created_idx ON events (user_id, created_at DESC);

-- Memory: durable facts about a user.
CREATE TABLE IF NOT EXISTS moon_durable_facts (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        text        NOT NULL,
  category       text        NOT NULL DEFAULT 'preference',
  content        text        NOT NULL,
  source_channel text,
  source_ref     text,
  forgotten_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS moon_durable_facts_user_active_idx
  ON moon_durable_facts (user_id, created_at DESC) WHERE forgotten_at IS NULL;

-- Memory: one record per incident, keyed by the id of the affected entity.
CREATE TABLE IF NOT EXISTS moon_incident_bundles (
  entity_id         text        PRIMARY KEY CHECK (entity_id = lower(entity_id)),
  incident_id      text,
  user_id          text,
  chat_session_ids uuid[]      NOT NULL DEFAULT '{}',
  metadata         jsonb       NOT NULL DEFAULT '{}',
  expires_at       timestamptz NOT NULL DEFAULT (now() + interval '90 days'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS moon_incident_bundles_user_idx
  ON moon_incident_bundles (user_id, updated_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS moon_incident_bundles_expires_idx ON moon_incident_bundles (expires_at);
CREATE INDEX IF NOT EXISTS moon_incident_bundles_chat_sessions_idx
  ON moon_incident_bundles USING gin (chat_session_ids);

CREATE TABLE IF NOT EXISTS moon_incident_outcomes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id    text        NOT NULL REFERENCES moon_incident_bundles(entity_id) ON DELETE CASCADE,
  user_id     text        NOT NULL,
  kind        text        NOT NULL,
  summary     text,
  payload     jsonb       NOT NULL DEFAULT '{}',
  recorded_at timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL DEFAULT (now() + interval '90 days')
);
CREATE INDEX IF NOT EXISTS moon_incident_outcomes_entity_recorded_idx
  ON moon_incident_outcomes (entity_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS moon_incident_outcomes_expires_idx ON moon_incident_outcomes (expires_at);

-- Memory: case notes a person confirmed.
CREATE TABLE IF NOT EXISTS moon_case_notes (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  signature_key      text        NOT NULL,
  user_id            text        NOT NULL,
  source_entity_id    text        REFERENCES moon_incident_bundles(entity_id) ON DELETE SET NULL,
  situation          text,
  attempts           jsonb       NOT NULL DEFAULT '[]',
  resolution         text,
  tell               text,
  status             text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'retired')),
  confirmed_by       text,
  confirmed_at       timestamptz,
  retrieved_n        int         NOT NULL DEFAULT 0,
  helpful_n          int         NOT NULL DEFAULT 0,
  consecutive_misses int         NOT NULL DEFAULT 0,
  retired_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL DEFAULT (now() + interval '90 days')
);
CREATE UNIQUE INDEX IF NOT EXISTS moon_case_notes_one_active_per_signature_idx
  ON moon_case_notes (signature_key) WHERE status IN ('draft', 'confirmed');
CREATE INDEX IF NOT EXISTS moon_case_notes_user_status_idx ON moon_case_notes (user_id, status);
CREATE INDEX IF NOT EXISTS moon_case_notes_expires_idx ON moon_case_notes (expires_at);

-- Decision trace: what the router and pipelines decided, and a weekly rollup.
CREATE TABLE IF NOT EXISTS moon_decision_records (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  trace_id       uuid        NOT NULL,
  step           text        NOT NULL,
  route          text,
  fallback_class text,
  details        jsonb       NOT NULL DEFAULT '{}',
  user_id        text,
  session_id     uuid        REFERENCES chat_sessions(id) ON DELETE SET NULL,
  latency_ms     int,
  recorded_at    timestamptz NOT NULL,
  expires_at     timestamptz NOT NULL DEFAULT (now() + interval '90 days'),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS moon_decision_records_step_recorded_idx
  ON moon_decision_records (step, recorded_at DESC);
CREATE INDEX IF NOT EXISTS moon_decision_records_expires_idx ON moon_decision_records (expires_at);

CREATE TABLE IF NOT EXISTS moon_decision_rollup_weekly (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  week_start     date        NOT NULL,
  step           text        NOT NULL,
  route          text        NOT NULL DEFAULT '',
  fallback_class text        NOT NULL DEFAULT '',
  count          int         NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (week_start, step, route, fallback_class)
);

-- updated_at maintenance.
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_sessions','skills','moon_durable_facts','moon_incident_bundles','moon_case_notes']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_updated_at ON %I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%s_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t, t);
  END LOOP;
END;
$$;
