import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { connect, migrate } from "./db.js";
import { rpcSource, runIndexer } from "./indexer.js";

const cfg = loadConfig();
const db = connect(cfg.DATABASE_URL);
await migrate(db);

const app = buildApp(db, cfg);
await app.listen({ port: cfg.PORT, host: "0.0.0.0" });

const ids = [cfg.REGISTRY_CONTRACT_ID, cfg.INTRODUCTIONS_CONTRACT_ID].filter((x): x is string => !!x);
let stop = () => {};
if (ids.length > 0) {
  stop = runIndexer(db, rpcSource(cfg.STELLAR_RPC_URL, ids), {
    startLedger: cfg.START_LEDGER,
    intervalMs: cfg.POLL_INTERVAL_MS,
    onError: (e) => console.error("indexer:", e),
  });
} else {
  console.warn("No contract ids configured; serving the API without indexing.");
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    stop();
    await app.close();
    await db.end();
    process.exit(0);
  });
}
