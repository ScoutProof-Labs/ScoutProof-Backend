import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { Db } from "./db.js";

const CHALLENGE_TTL_MS = 5 * 60_000;
const TOKEN_TTL_MS = 60 * 60_000;

const message = (address: string, nonce: string, expires: Date) =>
  `ScoutProof login\naddress: ${address}\nnonce: ${nonce}\nexpires: ${expires.toISOString()}`;

/** SEP-53: wallets sign sha256("Stellar Signed Message:\n" + message). */
export const sep53Digest = (msg: string): Buffer =>
  createHash("sha256").update(Buffer.concat([Buffer.from("Stellar Signed Message:\n"), Buffer.from(msg)])).digest();

export async function createChallenge(db: Db, address: string) {
  if (!StrKey.isValidEd25519PublicKey(address)) throw new Error("invalid_address");
  const nonce = randomBytes(16).toString("hex");
  const expires = new Date(Date.now() + CHALLENGE_TTL_MS);
  await db.query("INSERT INTO auth_challenges (nonce, address, expires_at) VALUES ($1,$2,$3)", [nonce, address, expires]);
  await db.query("DELETE FROM auth_challenges WHERE expires_at < now()");
  return { nonce, message: message(address, nonce, expires) };
}

/** Verify a signed challenge (one-time use) and mint a bearer token. */
export async function verifyChallenge(db: Db, secret: string, address: string, nonce: string, signatureB64: string) {
  const row = await db.query(
    "DELETE FROM auth_challenges WHERE nonce=$1 AND address=$2 RETURNING expires_at",
    [nonce, address],
  );
  const expires: Date | undefined = row.rows[0]?.expires_at;
  if (!expires || expires.getTime() < Date.now()) throw new Error("challenge_expired");
  const ok = Keypair.fromPublicKey(address).verify(
    sep53Digest(message(address, nonce, expires)),
    Buffer.from(signatureB64, "base64"),
  );
  if (!ok) throw new Error("bad_signature");
  return issueToken(secret, address);
}

function mac(secret: string, body: string) {
  return createHmac("sha256", secret).update(body).digest();
}

export function issueToken(secret: string, address: string, now = Date.now()) {
  const exp = now + TOKEN_TTL_MS;
  const body = Buffer.from(JSON.stringify({ a: address, exp })).toString("base64url");
  return { token: `${body}.${mac(secret, body).toString("base64url")}`, expiresAt: new Date(exp).toISOString() };
}

export function readToken(secret: string, token: string, now = Date.now()): string | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = mac(secret, body);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const { a, exp } = JSON.parse(Buffer.from(body, "base64url").toString());
    return typeof a === "string" && exp > now ? a : null;
  } catch {
    return null;
  }
}
