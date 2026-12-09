-- The scout's off-chain message (who they are, why they are asking, their encryption
-- public key). The chain stores only its SHA-256; the consent authority needs the body.
CREATE TABLE IF NOT EXISTS intro_messages (
  hash        text PRIMARY KEY,
  scout       text NOT NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
