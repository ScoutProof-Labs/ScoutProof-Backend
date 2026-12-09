import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { connect, migrate, type Db } from "../src/db.js";
import { syncOnce, type EventSource, type RawEvent } from "../src/indexer.js";
import { sep53Digest } from "../src/auth.js";
import { verifySignature } from "../src/sign.js";
import { addr, bool, bytes32, enumv, ev, H, i128, map, none, sha256, sym, u32, u64 } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;
// Keypair.sign returns a Uint8Array, whose toString ignores the encoding argument.
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
// Wallets sign per SEP-53.
const walletSign = (kp: Keypair, msg: string) => b64(kp.sign(sep53Digest(msg)));
const MIN = 10_000_000n;

describe.skipIf(!url)("indexer + API (postgres)", () => {
  let db: Db;
  let app: FastifyInstance;

  beforeAll(async () => {
    db = connect(url!);
    await migrate(db);
    app = buildApp(db, loadConfig({ MIN_STAKE: MIN.toString() } as NodeJS.ProcessEnv));
  });
  afterAll(async () => {
    await app.close();
    await db.end();
  });
  beforeEach(async () => {
    await db.query(`TRUNCATE processed_events, profiles, validators, attestations, disputes,
      introductions, envelopes, auth_challenges RESTART IDENTITY CASCADE`);
    await db.query("UPDATE indexer_state SET cursor=NULL, last_ledger=0");
  });

  const feed = (events: RawEvent[]): EventSource => ({
    fetch: async () => ({ events, cursor: `c${events.length}`, latestLedger: 100 }),
  });
  const get = async (path: string, token?: string) =>
    app.inject({ method: "GET", url: path, headers: token ? { authorization: `Bearer ${token}` } : {} });

  async function login(kp: Keypair): Promise<string> {
    const ch = (await app.inject({ method: "POST", url: "/v1/auth/challenge", payload: { address: kp.publicKey() } })).json();
    const signature = walletSign(kp, ch.message);
    const res = await app.inject({ method: "POST", url: "/v1/auth/verify", payload: { address: kp.publicKey(), nonce: ch.nonce, signature } });
    expect(res.statusCode).toBe(200);
    return res.json().token;
  }

  // Scenario mirrors the registry contract's own tests so the numbers can be compared.
  function scenario() {
    const [p1, p2, g2, v1, v2, ch] = Array.from({ length: 6 }, () => Keypair.random().publicKey()) as [string, string, string, string, string, string];
    const e = {
      profiles: [
        ev([sym("profile_registered"), addr(p1)], map({ guardian: none(), commitment: bytes32(H("01")) })),
        ev([sym("profile_registered"), addr(p2)], map({ guardian: addr(g2), commitment: bytes32(H("02")) })),
      ],
      stakes: [
        ev([sym("stake_changed"), addr(v1)], map({ stake: i128(MIN), active: bool(true) })), // weight 100
        ev([sym("stake_changed"), addr(v2)], map({ stake: i128(MIN * 3n), active: bool(true) })), // weight 300
      ],
      atts: [
        ev([sym("attested"), addr(p1), addr(v1)], map({ id: u64(1), kind: enumv("MatchPerformance"), score: u32(40), evidence_root: bytes32(H("aa")), expires_at: u64(0) })),
        ev([sym("attested"), addr(p1), addr(v2)], map({ id: u64(2), kind: enumv("MatchPerformance"), score: u32(80), evidence_root: bytes32(H("bb")), expires_at: u64(0) })),
        ev([sym("attested"), addr(p1), addr(v2)], map({ id: u64(3), kind: enumv("Conduct"), score: u32(10), evidence_root: bytes32(H("cc")), expires_at: u64(0) })),
      ],
    };
    return { p1, p2, g2, v1, v2, ch, e, all: [...e.profiles, ...e.stakes, ...e.atts] };
  }

  it("computes stake-weighted credentials identical to the contract's maths", async () => {
    const s = scenario();
    await syncOnce(db, feed(s.all), 0);
    const r = (await get(`/v1/players/${s.p1}`)).json();
    const mp = r.credentials.find((c: any) => c.kind === "MatchPerformance");
    expect(mp).toEqual({ kind: "MatchPerformance", count: 2, totalWeight: 400, weightedScore: 70 });
    expect(r.attestations).toHaveLength(3);
  });

  it("disputes remove claims immediately; an upheld one slashes and decays weight", async () => {
    const s = scenario();
    const dispute = [
      ev([sym("dispute_opened"), u64(2)], map({ challenger: addr(s.ch) })),
    ];
    await syncOnce(db, feed([...s.all, ...dispute]), 0);
    let mp = (await get(`/v1/players/${s.p1}`)).json().credentials.find((c: any) => c.kind === "MatchPerformance");
    expect(mp).toMatchObject({ count: 1, weightedScore: 40 });

    const resolved = [
      ev([sym("stake_changed"), addr(s.v2)], map({ stake: i128(MIN * 3n / 2n), active: bool(true) })),
      ev([sym("dispute_resolved"), u64(2)], map({ upheld: bool(true), slashed: i128(MIN * 3n / 2n) })),
    ];
    await syncOnce(db, feed(resolved), 0);
    const vals = (await get("/v1/validators")).json().validators;
    const v2 = vals.find((v: any) => v.address === s.v2);
    // 150% of min stake, one upheld dispute => 150*100/150 = 100
    expect(v2).toMatchObject({ weight: 100, upheldDisputes: 1, stake: (MIN * 3n / 2n).toString() });
    const rows = await db.query("SELECT status, slashed FROM disputes");
    expect(rows.rows[0]).toMatchObject({ status: "upheld", slashed: (MIN * 3n / 2n).toString() });
    expect((await db.query("SELECT status FROM attestations WHERE id=2")).rows[0].status).toBe("Slashed");
  });

  it("searches players by credential and respects filters", async () => {
    const s = scenario();
    await syncOnce(db, feed(s.all), 0);
    const hit = (await get("/v1/players?kind=MatchPerformance&minScore=60")).json().players;
    expect(hit.map((p: any) => p.subject)).toEqual([s.p1]);
    const none_ = (await get("/v1/players?kind=MatchPerformance&minScore=75")).json().players;
    expect(none_).toHaveLength(0);
    const all = (await get("/v1/players")).json().players;
    expect(all).toHaveLength(2);
    expect(all.find((p: any) => p.subject === s.p2).minor).toBe(true);
    expect((await get("/v1/players?minScore=999")).statusCode).toBe(400);
  });

  it("revoked and expired claims do not count", async () => {
    const s = scenario();
    const past = BigInt(Math.floor(Date.now() / 1000) - 60);
    const extra = [
      ev([sym("attested"), addr(s.p2), addr(s.v2)], map({ id: u64(9), kind: enumv("PhysicalTest"), score: u32(90), evidence_root: bytes32(H("dd")), expires_at: u64(past) })),
      ev([sym("attestation_revoked"), u64(1)], none()),
    ];
    await syncOnce(db, feed([...s.all, ...extra]), 0);
    expect((await get(`/v1/players/${s.p2}`)).json().credentials).toEqual([]);
    const mp = (await get(`/v1/players/${s.p1}`)).json().credentials.find((c: any) => c.kind === "MatchPerformance");
    expect(mp).toMatchObject({ count: 1, weightedScore: 80 });
  });

  it("applies events idempotently and resumes from the stored cursor", async () => {
    const s = scenario();
    const src = feed(s.all);
    expect(await syncOnce(db, src, 0)).toBe(s.all.length);
    expect(await syncOnce(db, src, 0)).toBe(0); // same ids again
    expect((await db.query("SELECT attested FROM validators WHERE address=$1", [s.v2])).rows[0].attested).toBe(2);
    expect((await db.query("SELECT cursor FROM indexer_state")).rows[0].cursor).toBe(`c${s.all.length}`);
  });

  it("signs responses and publishes the verification key", async () => {
    const res = await get("/v1/validators");
    const key = (await get("/v1/signing-key")).json();
    expect(res.headers["x-scoutproof-key"]).toBe(key.keyId);
    expect(verifySignature(key.publicKey, res.body, res.headers["x-scoutproof-signature"] as string)).toBe(true);
    expect(verifySignature(key.publicKey, res.body + " ", res.headers["x-scoutproof-signature"] as string)).toBe(false);
  });

  it("authenticates by signed challenge, one-time only", async () => {
    const kp = Keypair.random();
    const ch = (await app.inject({ method: "POST", url: "/v1/auth/challenge", payload: { address: kp.publicKey() } })).json();
    const bad = await app.inject({ method: "POST", url: "/v1/auth/verify", payload: { address: kp.publicKey(), nonce: ch.nonce, signature: walletSign(Keypair.random(), ch.message) } });
    expect(bad.statusCode).toBe(401);
    // the failed attempt consumed the nonce
    const sig = walletSign(kp, ch.message);
    const replay = await app.inject({ method: "POST", url: "/v1/auth/verify", payload: { address: kp.publicKey(), nonce: ch.nonce, signature: sig } });
    expect(replay.statusCode).toBe(401);
    expect((await get("/v1/me/introductions")).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/v1/auth/challenge", payload: { address: "nope" } })).statusCode).toBe(400);
  });

  it("delivers encrypted contact envelopes only along the consent path", async () => {
    const [scoutKp, guardianKp, kidKp, otherKp] = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
    const cipher = Buffer.from("ciphertext-encrypted-to-scout");
    const events = [
      ev([sym("profile_registered"), addr(kidKp.publicKey())], map({ guardian: addr(guardianKp.publicKey()), commitment: bytes32(H("02")) })),
      ev([sym("intro_requested"), addr(kidKp.publicKey()), addr(scoutKp.publicKey())],
        map({ id: u64(1), amount: i128(1000n), message_hash: bytes32(H("ee")), expires_at: u64(Math.floor(Date.now() / 1000) + 3600) })),
    ];
    await syncOnce(db, feed(events), 0);
    const [scout, guardian, kid, other] = await Promise.all([login(scoutKp), login(guardianKp), login(kidKp), login(otherKp)]);

    const put = (token: string, body: Buffer) =>
      app.inject({ method: "PUT", url: "/v1/introductions/1/envelope", headers: { authorization: `Bearer ${token}` }, payload: { ciphertext: body.toString("base64") } });

    // Not accepted yet.
    expect((await put(guardian, cipher)).statusCode).toBe(409);

    await syncOnce(db, feed([
      ev([sym("intro_accepted"), u64(1)], map({ envelope: bytes32(sha256(cipher)) })),
      ev([sym("intro_closed"), u64(1)], map({ status: enumv("Accepted") })),
    ]), 0);

    expect((await put(kid, cipher)).statusCode).toBe(404); // the minor has no authority
    expect((await put(other, cipher)).statusCode).toBe(404);
    expect((await put(guardian, Buffer.from("tampered"))).statusCode).toBe(422); // must match on-chain hash
    expect((await put(guardian, cipher)).statusCode).toBe(201);

    const fetched = await get("/v1/introductions/1/envelope", scout);
    expect(fetched.statusCode).toBe(200);
    expect(Buffer.from(fetched.json().ciphertext, "base64").equals(cipher)).toBe(true);
    expect((await get("/v1/introductions/1/envelope", other)).statusCode).toBe(404);
    expect((await get("/v1/introductions/1/envelope", guardian)).statusCode).toBe(404);

    const mineScout = (await get("/v1/me/introductions", scout)).json().introductions;
    const mineGuardian = (await get("/v1/me/introductions", guardian)).json().introductions;
    expect(mineScout[0]).toMatchObject({ role: "scout", status: "Accepted", envelopeUploaded: true });
    expect(mineGuardian[0]).toMatchObject({ role: "player" });
    expect((await get("/v1/me/introductions", other)).json().introductions).toHaveLength(0);
  });

  it("shares the scout's message only with the scout and the consent authority", async () => {
    const [scoutKp, guardianKp, kidKp, otherKp] = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
    const body = JSON.stringify({ club: "Lagos FC", note: "We'd like to talk", encPub: { kty: "EC" } });
    const hash = sha256(Buffer.from(body));
    await syncOnce(db, feed([
      ev([sym("profile_registered"), addr(kidKp.publicKey())], map({ guardian: addr(guardianKp.publicKey()), commitment: bytes32(H("02")) })),
      ev([sym("intro_requested"), addr(kidKp.publicKey()), addr(scoutKp.publicKey())],
        map({ id: u64(1), amount: i128(1000n), message_hash: bytes32(hash), expires_at: u64(Math.floor(Date.now() / 1000) + 3600) })),
    ]), 0);
    const [scout, guardian, kid, other] = await Promise.all([login(scoutKp), login(guardianKp), login(kidKp), login(otherKp)]);

    expect((await app.inject({ method: "POST", url: "/v1/intro-messages", payload: { body } })).statusCode).toBe(401);
    const post = await app.inject({ method: "POST", url: "/v1/intro-messages", headers: { authorization: `Bearer ${scout}` }, payload: { body } });
    expect(post.statusCode).toBe(201);
    expect(post.json().hash).toBe(hash);

    expect((await get("/v1/introductions/1/message", guardian)).json().body).toBe(body);
    expect((await get("/v1/introductions/1/message", scout)).json().body).toBe(body);
    expect((await get("/v1/introductions/1/message", kid)).statusCode).toBe(404); // the minor is not the authority
    expect((await get("/v1/introductions/1/message", other)).statusCode).toBe(404);
  });

  it("a declined or expired intro never exposes an envelope", async () => {
    const [scoutKp, playerKp] = [Keypair.random(), Keypair.random()];
    await syncOnce(db, feed([
      ev([sym("profile_registered"), addr(playerKp.publicKey())], map({ guardian: none(), commitment: bytes32(H("01")) })),
      ev([sym("intro_requested"), addr(playerKp.publicKey()), addr(scoutKp.publicKey())],
        map({ id: u64(5), amount: i128(1000n), message_hash: bytes32(H("ee")), expires_at: u64(Math.floor(Date.now() / 1000) + 3600) })),
      ev([sym("intro_closed"), u64(5)], map({ status: enumv("Declined") })),
    ]), 0);
    const scout = await login(scoutKp);
    expect((await get("/v1/introductions/5/envelope", scout)).statusCode).toBe(404);
    expect((await get("/v1/me/introductions", scout)).json().introductions[0].status).toBe("Declined");
  });
});
