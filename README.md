# ScoutProof Backend

Indexer and read API for the [ScoutProof contracts](../scoutproof-contracts). TypeScript, Fastify, Postgres.

## What it does

- **Indexer**: polls Stellar RPC `getEvents`, decodes the contracts' events, and projects them into
  Postgres. Every event is applied at most once (keyed by RPC event id), and the cursor advances only after
  a batch, so a crash at any point is safe to resume. Stellar ledgers are final, so there is no reorg logic.
- **Discovery API**: search players by credential (`kind`, `minScore`, `minCount`). Stake-weighted
  scores are computed in SQL with the same integer maths as the registry contract.
- **Consent-path delivery of contact details**: after a player's consent authority accepts an introduction
  on-chain, they upload a contact bundle *encrypted to the scout*. The server checks that its SHA-256 equals the hash
  committed on-chain, stores only ciphertext, and releases it only to the scout who paid. Declined or expired
  requests never expose anything.
- **Signed responses**: every successful response carries `x-scoutproof-signature` (ed25519 over the SHA-256
  of the body); the key is at `GET /v1/signing-key`. A client can prove what the indexer told it.
- **Auth**: sign-in-with-Stellar-key: `POST /v1/auth/challenge`, sign the message in a wallet (SEP-53), then
  `POST /v1/auth/verify` (one-time nonce) returns a 1h bearer token.

## API

| Route | Auth | |
|---|---|---|
| `GET /v1/players?kind=&minScore=&minCount=&limit=&offset=` | none | pseudonymous list with credentials |
| `GET /v1/players/:address` | none | profile, credentials, attestations |
| `GET /v1/validators` | none | stake, weight, upheld disputes |
| `GET /v1/me/introductions` | bearer | as scout or as player/guardian |
| `PUT /v1/introductions/:id/envelope` | bearer (consent authority) | upload encrypted bundle |
| `GET /v1/introductions/:id/envelope` | bearer (the scout) | fetch it |
| `POST /v1/intro-messages` | bearer (scout) | store the off-chain request message (its SHA-256 goes on-chain) |
| `GET /v1/introductions/:id/message` | bearer (scout or consent authority) | read it |
| `GET /v1/signing-key`, `GET /healthz` | none | |

## Run

```bash
cp .env.example .env            # set contract ids, AUTH_SECRET
docker compose up --build
# or
npm i && npm run dev
npm run seed                    # optional: demo data, no contracts needed

# tests (need a Postgres):
TEST_DATABASE_URL=postgres://user:pass@localhost/scoutproof_test npm test
```

## Limitations

- Sign-in supports classic `G...` keys only. Passkey / contract-account sign-in (SEP-45-style) is the
  next step and is needed for the planned passkey wallets.
- No rate limiting yet; put the API behind a gateway.
- Envelope encryption is the client's job (the server stores opaque bytes). The frontend will use the scout's
  public key.
- Public search lists minors by address and credential only. Contact is gated by the guardian, but you may
  want to hide minors from search entirely depending on your jurisdiction.
- `MIN_STAKE` must be kept in sync with the on-chain config.
