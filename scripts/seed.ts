/**
 * Fills a database with demo data by replaying synthetic contract events through the real
 * projector, so the UI can be explored without deployed contracts.
 *   DATABASE_URL=... npx tsx scripts/seed.ts
 */
import { Keypair } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config.js";
import { connect, migrate } from "../src/db.js";
import { syncOnce } from "../src/indexer.js";
import { addr, bool, bytes32, enumv, ev, i128, map, none, sym, u32, u64 } from "../test/helpers.js";

const cfg = loadConfig();
const db = connect(cfg.DATABASE_URL);
await migrate(db);

const kp = () => Keypair.random().publicKey();
const hex = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const MIN = cfg.MIN_STAKE;
const players = Array.from({ length: 6 }, kp);
const guardian = kp();
const [v1, v2, v3] = [kp(), kp(), kp()];
let id = 0;
const claim = (p: string, v: string, kind: string, score: number) =>
  ev([sym("attested"), addr(p), addr(v)], map({ id: u64(++id), kind: enumv(kind), score: u32(score), evidence_root: bytes32(hex(id)), expires_at: u64(0) }));

const events = [
  ...players.map((p, i) =>
    ev([sym("profile_registered"), addr(p)], map({ guardian: i === 5 ? addr(guardian) : none(), commitment: bytes32(hex(i + 1)) })),
  ),
  ev([sym("stake_changed"), addr(v1)], map({ stake: i128(MIN), active: bool(true) })),
  ev([sym("stake_changed"), addr(v2)], map({ stake: i128(MIN * 4n), active: bool(true) })),
  ev([sym("stake_changed"), addr(v3)], map({ stake: i128(MIN * 2n), active: bool(true) })),
  claim(players[0]!, v1, "MatchPerformance", 72), claim(players[0]!, v2, "MatchPerformance", 85),
  claim(players[0]!, v2, "PhysicalTest", 90), claim(players[0]!, v3, "Identity", 100),
  claim(players[1]!, v1, "MatchPerformance", 55), claim(players[1]!, v3, "ClubMembership", 100),
  claim(players[2]!, v2, "MatchPerformance", 91), claim(players[2]!, v2, "Conduct", 95),
  claim(players[3]!, v3, "PhysicalTest", 64),
  claim(players[5]!, v2, "MatchPerformance", 78), claim(players[5]!, v1, "Identity", 100),
  // a disputed-and-slashed claim on player 4
  claim(players[4]!, v1, "MatchPerformance", 99),
  ev([sym("dispute_opened"), u64(id)], map({ challenger: addr(kp()) })),
  ev([sym("stake_changed"), addr(v1)], map({ stake: i128(MIN / 2n), active: bool(false) })),
  ev([sym("dispute_resolved"), u64(id)], map({ upheld: bool(true), slashed: i128(MIN / 2n) })),
];

const applied = await syncOnce(db, { fetch: async () => ({ events, cursor: "seed", latestLedger: 1 }) }, 0);
console.log(`Seeded ${applied} events. Sample player: ${players[0]}`);
await db.end();
