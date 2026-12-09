import { rpc, type xdr } from "@stellar/stellar-sdk";
import { decodeEvent } from "./events.js";
import { applyEvent } from "./projector.js";
import type { Db } from "./db.js";

export interface RawEvent {
  id: string;
  ledgerClosedAt: string;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
  inSuccessfulContractCall?: boolean;
}

export interface EventPage {
  events: RawEvent[];
  cursor: string | null;
  latestLedger: number;
}

/** Where events come from. Swappable so the indexer can be tested without a network. */
export interface EventSource {
  fetch(args: { cursor: string | null; startLedger: number }): Promise<EventPage>;
}

export function rpcSource(url: string, contractIds: string[]): EventSource {
  const server = new rpc.Server(url, { allowHttp: url.startsWith("http://") });
  return {
    async fetch({ cursor, startLedger }) {
      let start = startLedger;
      if (!cursor && start <= 0) start = (await server.getLatestLedger()).sequence;
      const res = await server.getEvents({
        ...(cursor ? { cursor } : { startLedger: start }),
        filters: [{ type: "contract", contractIds }],
        limit: 200,
      });
      return {
        events: res.events.map((e) => ({
          id: e.id,
          ledgerClosedAt: e.ledgerClosedAt,
          topic: e.topic,
          value: e.value,
          inSuccessfulContractCall: e.inSuccessfulContractCall,
        })),
        cursor: res.cursor ?? null,
        latestLedger: res.latestLedger,
      };
    },
  };
}

/**
 * Pull one page, apply every known event idempotently, then advance the cursor.
 * Stellar ledgers are final, so there is no reorg handling to do; the risks are
 * crashes mid-batch (handled by per-event idempotency) and gaps from RPC retention.
 * Returns the number of events applied.
 */
export async function syncOnce(db: Db, source: EventSource, startLedger: number): Promise<number> {
  const st = await db.query("SELECT cursor FROM indexer_state WHERE id = 1");
  const cursor: string | null = st.rows[0]?.cursor ?? null;
  const page = await source.fetch({ cursor, startLedger });

  let applied = 0;
  for (const raw of page.events) {
    if (raw.inSuccessfulContractCall === false) continue;
    const ev = decodeEvent(raw.topic, raw.value);
    if (!ev) continue;
    if (await applyEvent(db, ev, { id: raw.id, at: new Date(raw.ledgerClosedAt) })) applied++;
  }
  if (page.cursor && page.cursor !== cursor) {
    await db.query("UPDATE indexer_state SET cursor=$1, last_ledger=$2 WHERE id=1", [page.cursor, page.latestLedger]);
  }
  return applied;
}

export function runIndexer(
  db: Db,
  source: EventSource,
  opts: { startLedger: number; intervalMs: number; onError?: (e: unknown) => void },
): () => void {
  let stopped = false;
  (async () => {
    while (!stopped) {
      try {
        const n = await syncOnce(db, source, opts.startLedger);
        // If we got work, immediately look for more; otherwise sleep.
        if (n > 0) continue;
      } catch (e) {
        opts.onError?.(e);
      }
      await new Promise((r) => setTimeout(r, opts.intervalMs));
    }
  })();
  return () => {
    stopped = true;
  };
}
