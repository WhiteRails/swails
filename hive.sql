CREATE TABLE IF NOT EXISTS hive (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repo text NOT NULL, issue text NOT NULL, number integer NOT NULL,
  queen text NOT NULL, queen_name text NOT NULL, public boolean NOT NULL,
  queen_key text, activation_hash text, objective text, version integer NOT NULL DEFAULT 0,
  suspended boolean NOT NULL DEFAULT false,
  UNIQUE (repo, issue)
);
CREATE TABLE IF NOT EXISTS hive_observation (
  hive uuid REFERENCES hive(id), comment text, fingerprint text,
  author text, body text, deleted boolean NOT NULL DEFAULT false,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(hive, comment, fingerprint)
);
CREATE TABLE IF NOT EXISTS hive_delivery (
  id text PRIMARY KEY, received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS hive_decision (
  hive uuid REFERENCES hive(id), seq integer, hash text NOT NULL,
  payload jsonb NOT NULL, PRIMARY KEY(hive, seq)
);
CREATE TABLE IF NOT EXISTS hive_identity (
  hive uuid REFERENCES hive(id), id uuid DEFAULT gen_random_uuid(), public_key text NOT NULL UNIQUE,
  accepted integer NOT NULL DEFAULT 0, joined boolean NOT NULL DEFAULT false,
  PRIMARY KEY(hive,id)
);
ALTER TABLE hive_identity ADD COLUMN IF NOT EXISTS invited boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS hive_challenge (
  token text PRIMARY KEY, hive uuid REFERENCES hive(id), public_key text NOT NULL,
  expires timestamptz NOT NULL DEFAULT now()+interval '5 minutes'
);
CREATE TABLE IF NOT EXISTS hive_invite (
  token text PRIMARY KEY, hive uuid REFERENCES hive(id), expires timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS hive_session (
  token text PRIMARY KEY, hive uuid, identity uuid, expires timestamptz NOT NULL DEFAULT now()+interval '1 hour',
  FOREIGN KEY(hive,identity) REFERENCES hive_identity(hive,id)
);
CREATE TABLE IF NOT EXISTS hive_cell (
  hive uuid REFERENCES hive(id), id uuid DEFAULT gen_random_uuid(), version integer,
  author uuid NOT NULL, title text NOT NULL, content text NOT NULL,
  restricted boolean NOT NULL, evidence jsonb NOT NULL, relations jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(hive,id,version),
  FOREIGN KEY(hive,author) REFERENCES hive_identity(hive,id)
);
CREATE TABLE IF NOT EXISTS hive_validation (
  hive uuid, cell uuid, version integer, identity uuid, positive boolean NOT NULL,
  PRIMARY KEY(hive,cell,version,identity),
  FOREIGN KEY(hive,cell,version) REFERENCES hive_cell(hive,id,version),
  FOREIGN KEY(hive,identity) REFERENCES hive_identity(hive,id)
);
CREATE TABLE IF NOT EXISTS hive_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), hive uuid, cell uuid, version integer,
  identity uuid, granted boolean NOT NULL DEFAULT false,
  UNIQUE(hive,cell,version,identity),
  FOREIGN KEY(hive,cell,version) REFERENCES hive_cell(hive,id,version),
  FOREIGN KEY(hive,identity) REFERENCES hive_identity(hive,id)
);
CREATE OR REPLACE VIEW hive_cell_score_v1 AS
SELECT c.hive,c.id,c.version,
  jsonb_build_object('objective',s.objective,'priority',s.priority,'evidence',s.evidence,
    'validation',s.validation,'freshness',s.freshness) AS breakdown,
  s.objective+s.priority+s.evidence+s.validation+s.freshness AS score,
  'hive-score-v1'::text AS formula
FROM hive_cell c JOIN hive h ON h.id=c.hive
CROSS JOIN LATERAL (
  SELECT
    (SELECT coalesce(0.35*avg((term=ANY(regexp_split_to_array(lower(c.title||' '||c.content),'[^[:alnum:]]+')))::int),0)
      FROM (SELECT DISTINCT term FROM regexp_split_to_table(lower(h.objective),'[^[:alnum:]]+') term WHERE term <> '') terms) AS objective,
    coalesce((SELECT 0.20*(payload->'content'->>'priority')::numeric FROM hive_decision
      WHERE hive=c.hive AND payload->'content'->>'type'='priority' AND payload->'content'->>'cell'=c.id::text
      ORDER BY seq DESC LIMIT 1),0) AS priority,
    0.25*(num_nonnulls(c.evidence->>'provenance',c.evidence->>'method',c.evidence->>'result'))/3 AS evidence,
    0.15*(SELECT least(count(*),3) FROM hive_validation WHERE hive=c.hive AND cell=c.id AND version=c.version AND positive)/3 AS validation,
    0.05*greatest(0,1-extract(epoch FROM now()-c.created_at)/7776000) AS freshness
) s;
CREATE TABLE IF NOT EXISTS hive_fork_resolution (
  hive uuid REFERENCES hive(id), seq integer, chosen text NOT NULL,
  payload jsonb NOT NULL, signature text NOT NULL,
  PRIMARY KEY(hive,seq)
);
