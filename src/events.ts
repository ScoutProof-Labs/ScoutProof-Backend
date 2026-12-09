import { scValToNative, xdr } from "@stellar/stellar-sdk";

/** Typed contract events, decoded from Soroban XDR. Mirrors `#[contractevent]`s in the contracts. */
export type DomainEvent =
  | { name: "profile_registered"; subject: string; guardian: string | null; commitment: string }
  | { name: "commitment_updated"; subject: string; commitment: string }
  | { name: "guardian_released"; subject: string }
  | { name: "stake_changed"; validator: string; stake: bigint; active: boolean }
  | {
      name: "attested";
      subject: string;
      validator: string;
      id: bigint;
      kind: string;
      score: number;
      evidenceRoot: string;
      expiresAt: bigint;
    }
  | { name: "attestation_revoked"; id: bigint }
  | { name: "dispute_opened"; id: bigint; challenger: string }
  | { name: "dispute_resolved"; id: bigint; upheld: boolean; slashed: bigint }
  | {
      name: "intro_requested";
      subject: string;
      scout: string;
      id: bigint;
      amount: bigint;
      messageHash: string;
      expiresAt: bigint;
    }
  | { name: "intro_accepted"; id: bigint; envelope: string }
  | { name: "intro_closed"; id: bigint; status: string };

const hex = (v: unknown): string => Buffer.from(v as Uint8Array).toString("hex");
/** Unit enum variants arrive as `["Variant"]`. */
const variant = (v: unknown): string => (Array.isArray(v) ? String(v[0]) : String(v));
const opt = <T>(v: unknown, f: (x: unknown) => T): T | null => (v === null || v === undefined ? null : f(v));

/**
 * Decode one raw contract event. Topic 0 is the snake_case event name, the remaining
 * topics are the `#[topic]` fields in declaration order, and the data is a map of the rest.
 * Returns null for events this indexer does not know (e.g. token transfers).
 */
export function decodeEvent(topics: xdr.ScVal[], value: xdr.ScVal): DomainEvent | null {
  if (topics.length === 0) return null;
  const t = topics.map((x) => scValToNative(x));
  if (typeof t[0] !== "string") return null;
  const d = scValToNative(value) as Record<string, unknown>;

  switch (t[0]) {
    case "profile_registered":
      return {
        name: "profile_registered",
        subject: t[1] as string,
        guardian: opt(d.guardian, String),
        commitment: hex(d.commitment),
      };
    case "commitment_updated":
      return { name: "commitment_updated", subject: t[1] as string, commitment: hex(d.commitment) };
    case "guardian_released":
      return { name: "guardian_released", subject: t[1] as string };
    case "stake_changed":
      return { name: "stake_changed", validator: t[1] as string, stake: BigInt(d.stake as bigint), active: Boolean(d.active) };
    case "attested":
      return {
        name: "attested",
        subject: t[1] as string,
        validator: t[2] as string,
        id: BigInt(d.id as bigint),
        kind: variant(d.kind),
        score: Number(d.score),
        evidenceRoot: hex(d.evidence_root),
        expiresAt: BigInt(d.expires_at as bigint),
      };
    case "attestation_revoked":
      return { name: "attestation_revoked", id: BigInt(t[1] as bigint) };
    case "dispute_opened":
      return { name: "dispute_opened", id: BigInt(t[1] as bigint), challenger: String(d.challenger) };
    case "dispute_resolved":
      return { name: "dispute_resolved", id: BigInt(t[1] as bigint), upheld: Boolean(d.upheld), slashed: BigInt(d.slashed as bigint) };
    case "intro_requested":
      return {
        name: "intro_requested",
        subject: t[1] as string,
        scout: t[2] as string,
        id: BigInt(d.id as bigint),
        amount: BigInt(d.amount as bigint),
        messageHash: hex(d.message_hash),
        expiresAt: BigInt(d.expires_at as bigint),
      };
    case "intro_accepted":
      return { name: "intro_accepted", id: BigInt(t[1] as bigint), envelope: hex(d.envelope) };
    case "intro_closed":
      return { name: "intro_closed", id: BigInt(t[1] as bigint), status: variant(d.status) };
    default:
      return null;
  }
}
