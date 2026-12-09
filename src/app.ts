import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { createChallenge, readToken, verifyChallenge } from "./auth.js";
import { createSigner } from "./sign.js";

const KINDS = ["Identity", "ClubMembership", "MatchPerformance", "PhysicalTest", "Conduct"] as const;

/** Mirrors `weight_of` in the registry contract (integer maths, same rounding). */
const WEIGHT_SQL = `CASE WHEN v.active THEN
  div(LEAST(GREATEST(div(v.stake * 100, $1::numeric), 100), 1000) * 100, (100 + 50 * v.upheld)::numeric)::int
  ELSE 0 END`;

const LIVE_CTE = `
live AS (
  SELECT a.subject, a.kind, a.score, ${WEIGHT_SQL} AS weight
  FROM attestations a JOIN validators v ON v.address = a.validator
  WHERE a.status = 'Active' AND (a.expires_at IS NULL OR a.expires_at > now())
),
cred AS (
  SELECT subject, kind, count(*)::int AS count, sum(weight)::int AS total_weight,
         div(sum(score * weight), sum(weight))::int AS weighted_score
  FROM live WHERE weight > 0 GROUP BY subject, kind
)`;

declare module "fastify" {
  interface FastifyRequest {
    address?: string;
  }
}

export function buildApp(db: Db, cfg: Config): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: cfg.MAX_ENVELOPE_BYTES * 2 });
  const signer = createSigner(cfg.SIGNING_KEY);
  const minStake = cfg.MIN_STAKE.toString();

  // Sign every successful JSON response.
  app.addHook("onSend", async (_req, reply, payload) => {
    if (typeof payload === "string" && reply.statusCode < 400) {
      reply.header("x-scoutproof-key", signer.keyId);
      reply.header("x-scoutproof-signature", signer.sign(payload));
    }
    return payload;
  });

  const requireAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const h = req.headers.authorization ?? "";
    const who = h.startsWith("Bearer ") ? readToken(cfg.AUTH_SECRET, h.slice(7)) : null;
    if (!who) return reply.code(401).send({ error: "unauthorized" });
    req.address = who;
  };

  app.get("/healthz", async () => {
    const r = await db.query("SELECT last_ledger FROM indexer_state WHERE id=1");
    return { ok: true, indexedLedger: Number(r.rows[0]?.last_ledger ?? 0) };
  });

  app.get("/v1/signing-key", async () => ({ algorithm: "ed25519", keyId: signer.keyId, publicKey: signer.publicKeyB64 }));

  // ---- discovery -----------------------------------------------------------

  const listQuery = z.object({
    kind: z.enum(KINDS).optional(),
    minScore: z.coerce.number().int().min(0).max(100).default(0),
    minCount: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  });

  app.get("/v1/players", async (req, reply) => {
    const q = listQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: "bad_request", details: q.error.issues });
    const { kind, minScore, minCount, limit, offset } = q.data;
    const r = await db.query(
      `WITH ${LIVE_CTE}
       SELECT p.subject, (p.guardian IS NOT NULL) AS minor, p.created_at AS "registeredAt",
         COALESCE(json_agg(json_build_object('kind', c.kind, 'count', c.count,
           'totalWeight', c.total_weight, 'weightedScore', c.weighted_score))
           FILTER (WHERE c.kind IS NOT NULL), '[]') AS credentials
       FROM profiles p LEFT JOIN cred c ON c.subject = p.subject
       WHERE ($2::text IS NULL OR EXISTS (
         SELECT 1 FROM cred x WHERE x.subject = p.subject AND x.kind = $2
           AND x.weighted_score >= $3 AND x.count >= $4))
       GROUP BY p.subject, p.guardian, p.created_at
       ORDER BY max(c.weighted_score) FILTER (WHERE c.kind = $2) DESC NULLS LAST, p.created_at DESC
       LIMIT $5 OFFSET $6`,
      [minStake, kind ?? null, minScore, minCount, limit, offset],
    );
    return { players: r.rows, limit, offset };
  });

  app.get<{ Params: { address: string } }>("/v1/players/:address", async (req, reply) => {
    const { address } = req.params;
    const p = await db.query(
      `SELECT subject, (guardian IS NOT NULL) AS minor, commitment, created_at AS "registeredAt"
       FROM profiles WHERE subject=$1`,
      [address],
    );
    if (!p.rows[0]) return reply.code(404).send({ error: "not_found" });
    const cred = await db.query(
      `WITH ${LIVE_CTE}
       SELECT kind, count, total_weight AS "totalWeight", weighted_score AS "weightedScore"
       FROM cred WHERE subject = $2 ORDER BY kind`,
      [minStake, address],
    );
    const atts = await db.query(
      `SELECT id, kind, validator, score, evidence_root AS "evidenceRoot", issued_at AS "issuedAt",
              expires_at AS "expiresAt", status
       FROM attestations WHERE subject=$1 ORDER BY id DESC LIMIT 200`,
      [address],
    );
    return { profile: p.rows[0], credentials: cred.rows, attestations: atts.rows };
  });

  app.get("/v1/validators", async () => {
    const r = await db.query(
      `SELECT v.address, v.stake, v.active, v.attested, v.upheld AS "upheldDisputes", ${WEIGHT_SQL} AS weight
       FROM validators v ORDER BY weight DESC, v.attested DESC LIMIT 200`,
      [minStake],
    );
    return { validators: r.rows };
  });

  // ---- auth ----------------------------------------------------------------

  app.post("/v1/auth/challenge", async (req, reply) => {
    const b = z.object({ address: z.string() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad_request" });
    try {
      return await createChallenge(db, b.data.address);
    } catch {
      return reply.code(400).send({ error: "invalid_address" });
    }
  });

  app.post("/v1/auth/verify", async (req, reply) => {
    const b = z.object({ address: z.string(), nonce: z.string(), signature: z.string() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad_request" });
    try {
      return await verifyChallenge(db, cfg.AUTH_SECRET, b.data.address, b.data.nonce, b.data.signature);
    } catch {
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  // ---- introductions & encrypted contact envelopes -------------------------

  app.get("/v1/me/introductions", { preHandler: requireAuth }, async (req) => {
    const me = req.address!;
    const r = await db.query(
      `SELECT i.id, i.subject, i.scout, i.amount, i.message_hash AS "messageHash", i.status,
              i.expires_at AS "expiresAt", i.created_at AS "createdAt", i.envelope,
              CASE WHEN i.scout = $1 THEN 'scout' ELSE 'player' END AS role,
              EXISTS (SELECT 1 FROM envelopes e WHERE e.intro_id = i.id) AS "envelopeUploaded"
       FROM introductions i LEFT JOIN profiles p ON p.subject = i.subject
       WHERE i.scout = $1 OR COALESCE(p.guardian, i.subject) = $1
       ORDER BY i.id DESC LIMIT 200`,
      [me],
    );
    return { introductions: r.rows };
  });

  // The scout stores their off-chain message; its SHA-256 is what goes on-chain.
  app.post("/v1/intro-messages", { preHandler: requireAuth }, async (req, reply) => {
    const b = z.object({ body: z.string().min(1).max(4096) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad_request" });
    const hash = createHash("sha256").update(b.data.body, "utf8").digest("hex");
    await db.query(
      "INSERT INTO intro_messages (hash, scout, body) VALUES ($1,$2,$3) ON CONFLICT (hash) DO NOTHING",
      [hash, req.address, b.data.body],
    );
    return reply.code(201).send({ hash });
  });

  // Readable only by the scout who wrote it and the player's consent authority.
  app.get<{ Params: { id: string } }>("/v1/introductions/:id/message", { preHandler: requireAuth }, async (req, reply) => {
    if (!/^\d+$/.test(req.params.id)) return reply.code(400).send({ error: "bad_request" });
    const r = await db.query(
      `SELECT m.body, i.scout, COALESCE(p.guardian, i.subject) AS authority
       FROM introductions i
       JOIN intro_messages m ON m.hash = i.message_hash
       LEFT JOIN profiles p ON p.subject = i.subject
       WHERE i.id = $1`,
      [req.params.id],
    );
    const row = r.rows[0];
    if (!row || (row.scout !== req.address && row.authority !== req.address)) return reply.code(404).send({ error: "not_found" });
    return { body: row.body };
  });

  // The player's consent authority uploads the contact bundle, encrypted to the scout.
  app.put<{ Params: { id: string } }>("/v1/introductions/:id/envelope", { preHandler: requireAuth }, async (req, reply) => {
    const b = z.object({ ciphertext: z.string().min(1) }).safeParse(req.body);
    if (!b.success || !/^\d+$/.test(req.params.id)) return reply.code(400).send({ error: "bad_request" });
    const bytes = Buffer.from(b.data.ciphertext, "base64");
    if (bytes.length === 0 || bytes.length > cfg.MAX_ENVELOPE_BYTES) return reply.code(413).send({ error: "too_large" });

    const r = await db.query(
      `SELECT i.status, i.envelope, COALESCE(p.guardian, i.subject) AS authority
       FROM introductions i LEFT JOIN profiles p ON p.subject = i.subject WHERE i.id = $1`,
      [req.params.id],
    );
    const row = r.rows[0];
    if (!row || row.authority !== req.address) return reply.code(404).send({ error: "not_found" });
    if (row.status !== "Accepted" || !row.envelope) return reply.code(409).send({ error: "not_accepted_yet" });
    // The hash the authority committed to on-chain must match what is uploaded.
    if (createHash("sha256").update(bytes).digest("hex") !== row.envelope)
      return reply.code(422).send({ error: "hash_mismatch" });

    await db.query(
      `INSERT INTO envelopes (intro_id, hash, ciphertext) VALUES ($1,$2,$3)
       ON CONFLICT (intro_id) DO NOTHING`,
      [req.params.id, row.envelope, bytes],
    );
    return reply.code(201).send({ ok: true });
  });

  // Only the scout who paid can fetch it, and only after acceptance.
  app.get<{ Params: { id: string } }>("/v1/introductions/:id/envelope", { preHandler: requireAuth }, async (req, reply) => {
    if (!/^\d+$/.test(req.params.id)) return reply.code(400).send({ error: "bad_request" });
    const r = await db.query(
      `SELECT e.ciphertext, e.hash FROM envelopes e JOIN introductions i ON i.id = e.intro_id
       WHERE i.id = $1 AND i.scout = $2 AND i.status = 'Accepted'`,
      [req.params.id, req.address],
    );
    if (!r.rows[0]) return reply.code(404).send({ error: "not_found" });
    return { hash: r.rows[0].hash, ciphertext: (r.rows[0].ciphertext as Buffer).toString("base64") };
  });

  return app;
}
