CREATE TABLE IF NOT EXISTS indexer_state (
  id            int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cursor        text,
  last_ledger   bigint NOT NULL DEFAULT 0
);
INSERT INTO indexer_state (id) VALUES (1) ON CONFLICT DO NOTHING;

-- Idempotency: an event is applied at most once, even if the indexer restarts mid-batch.
CREATE TABLE IF NOT EXISTS processed_events (
  event_id text PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS profiles (
  subject     text PRIMARY KEY,
  guardian    text,                       -- null for adults / after release
  commitment  text NOT NULL,
  created_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS validators (
  address     text PRIMARY KEY,
  stake       numeric(40,0) NOT NULL DEFAULT 0,
  active      boolean NOT NULL DEFAULT false,
  attested    int NOT NULL DEFAULT 0,
  upheld      int NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS attestations (
  id            bigint PRIMARY KEY,
  subject       text NOT NULL,
  validator     text NOT NULL,
  kind          text NOT NULL,
  evidence_root text NOT NULL,
  score         int NOT NULL,
  issued_at     timestamptz NOT NULL,
  expires_at    timestamptz,              -- null = never
  status        text NOT NULL DEFAULT 'Active'
);
CREATE INDEX IF NOT EXISTS attestations_subject_idx ON attestations (subject);

CREATE TABLE IF NOT EXISTS disputes (
  id             bigserial PRIMARY KEY,
  attestation_id bigint NOT NULL,
  challenger     text NOT NULL,
  status         text NOT NULL DEFAULT 'open',   -- open | upheld | rejected
  slashed        numeric(40,0),
  opened_at      timestamptz NOT NULL,
  resolved_at    timestamptz
);

CREATE TABLE IF NOT EXISTS introductions (
  id           bigint PRIMARY KEY,
  subject      text NOT NULL,
  scout        text NOT NULL,
  amount       numeric(40,0) NOT NULL,
  message_hash text NOT NULL,
  expires_at   timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'Pending',
  envelope     text,                       -- hash of the encrypted contact bundle
  created_at   timestamptz NOT NULL,
  closed_at    timestamptz
);
CREATE INDEX IF NOT EXISTS introductions_scout_idx ON introductions (scout);
CREATE INDEX IF NOT EXISTS introductions_subject_idx ON introductions (subject);

-- Encrypted contact bundles. The server never sees plaintext.
CREATE TABLE IF NOT EXISTS envelopes (
  intro_id    bigint PRIMARY KEY REFERENCES introductions (id),
  hash        text NOT NULL,
  ciphertext  bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_challenges (
  nonce       text PRIMARY KEY,
  address     text NOT NULL,
  expires_at  timestamptz NOT NULL
);
