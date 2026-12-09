import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().default("postgres://localhost/scoutproof"),
  PORT: z.coerce.number().default(8080),
  STELLAR_RPC_URL: z.string().default("https://soroban-testnet.stellar.org"),
  REGISTRY_CONTRACT_ID: z.string().optional(),
  INTRODUCTIONS_CONTRACT_ID: z.string().optional(),
  START_LEDGER: z.coerce.number().default(0),
  POLL_INTERVAL_MS: z.coerce.number().default(5000),
  /** Must match the registry's `min_stake`; used to compute validator weight. */
  MIN_STAKE: z.coerce.bigint().default(10_000_000n),
  /** HMAC secret for session tokens. */
  AUTH_SECRET: z.string().min(16).default("dev-only-change-me-please"),
  /** Base64 PKCS8 ed25519 key used to sign API responses. Ephemeral if unset. */
  SIGNING_KEY: z.string().optional(),
  /** Maximum ciphertext accepted per contact envelope. */
  MAX_ENVELOPE_BYTES: z.coerce.number().default(16_384),
});

export type Config = z.infer<typeof schema>;
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => schema.parse(env);
