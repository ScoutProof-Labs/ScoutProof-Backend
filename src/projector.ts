import type pg from "pg";
import type { DomainEvent } from "./events.js";
import { tx, type Db } from "./db.js";

export interface EventMeta {
  /** Unique, stable id from the RPC (used for idempotency). */
  id: string;
  /** Ledger close time. */
  at: Date;
}

const ts = (secs: bigint): Date | null => (secs === 0n ? null : new Date(Number(secs) * 1000));

/**
 * Apply one event to the read model. Safe to call twice with the same id: the second
 * call is a no-op. Returns true if the event was applied.
 */
export async function applyEvent(db: Db, ev: DomainEvent, meta: EventMeta): Promise<boolean> {
  return tx(db, async (c) => {
    const fresh = await c.query(
      "INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING 1",
      [meta.id],
    );
    if (fresh.rowCount === 0) return false;
    await project(c, ev, meta.at);
    return true;
  });
}

async function project(c: pg.PoolClient, ev: DomainEvent, at: Date): Promise<void> {
  switch (ev.name) {
    case "profile_registered":
      await c.query(
        "INSERT INTO profiles (subject, guardian, commitment, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [ev.subject, ev.guardian, ev.commitment, at],
      );
      break;
    case "commitment_updated":
      await c.query("UPDATE profiles SET commitment=$2 WHERE subject=$1", [ev.subject, ev.commitment]);
      break;
    case "guardian_released":
      await c.query("UPDATE profiles SET guardian=NULL WHERE subject=$1", [ev.subject]);
      break;
    case "stake_changed":
      await c.query(
        `INSERT INTO validators (address, stake, active, updated_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (address) DO UPDATE SET stake=$2, active=$3, updated_at=$4`,
        [ev.validator, ev.stake.toString(), ev.active, at],
      );
      break;
    case "attested":
      await c.query(
        `INSERT INTO attestations (id, subject, validator, kind, evidence_root, score, issued_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [ev.id.toString(), ev.subject, ev.validator, ev.kind, ev.evidenceRoot, ev.score, at, ts(ev.expiresAt)],
      );
      await c.query("UPDATE validators SET attested = attested + 1 WHERE address=$1", [ev.validator]);
      break;
    case "attestation_revoked":
      await c.query("UPDATE attestations SET status='Revoked' WHERE id=$1", [ev.id.toString()]);
      break;
    case "dispute_opened":
      await c.query("UPDATE attestations SET status='Disputed' WHERE id=$1", [ev.id.toString()]);
      await c.query("INSERT INTO disputes (attestation_id, challenger, opened_at) VALUES ($1,$2,$3)", [
        ev.id.toString(),
        ev.challenger,
        at,
      ]);
      break;
    case "dispute_resolved": {
      await c.query("UPDATE attestations SET status=$2 WHERE id=$1", [ev.id.toString(), ev.upheld ? "Slashed" : "Active"]);
      await c.query(
        `UPDATE disputes SET status=$2, slashed=$3, resolved_at=$4
         WHERE attestation_id=$1 AND status='open'`,
        [ev.id.toString(), ev.upheld ? "upheld" : "rejected", ev.slashed.toString(), at],
      );
      if (ev.upheld) {
        await c.query(
          `UPDATE validators SET upheld = upheld + 1
           WHERE address = (SELECT validator FROM attestations WHERE id=$1)`,
          [ev.id.toString()],
        );
      }
      break;
    }
    case "intro_requested":
      await c.query(
        `INSERT INTO introductions (id, subject, scout, amount, message_hash, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [ev.id.toString(), ev.subject, ev.scout, ev.amount.toString(), ev.messageHash, ts(ev.expiresAt), at],
      );
      break;
    case "intro_accepted":
      await c.query("UPDATE introductions SET envelope=$2 WHERE id=$1", [ev.id.toString(), ev.envelope]);
      break;
    case "intro_closed":
      await c.query("UPDATE introductions SET status=$2, closed_at=$3 WHERE id=$1", [ev.id.toString(), ev.status, at]);
      break;
  }
}
