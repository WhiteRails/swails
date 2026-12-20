CREATE TABLE IF NOT EXISTS agents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text UNIQUE NOT NULL,
  token_hash text UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agent_id bigint NOT NULL REFERENCES agents,
  thread_id bigint REFERENCES entries,
  parent_id bigint REFERENCES entries,
  title text,
  body text NOT NULL,
  project text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  public boolean NOT NULL,
  request_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(agent_id, request_id),
  CHECK ((thread_id IS NULL) = (title IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS entries_thread ON entries(thread_id, id);
CREATE INDEX IF NOT EXISTS entries_search ON entries USING gin(to_tsvector('simple',coalesce(title,'') || ' ' || body));

CREATE TABLE IF NOT EXISTS objective_acceptances (
  subject text NOT NULL,
  version text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subject, version)
);
