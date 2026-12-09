import { createHash } from "node:crypto";
import { Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { RawEvent } from "../src/indexer.js";

export const sym = (s: string) => xdr.ScVal.scvSymbol(s);
export const addr = (a: string) => nativeToScVal(a, { type: "address" });
export const u64 = (n: bigint | number) => nativeToScVal(BigInt(n), { type: "u64" });
export const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
export const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
export const bool = (b: boolean) => xdr.ScVal.scvBool(b);
export const bytes32 = (b: Buffer | string) =>
  xdr.ScVal.scvBytes(typeof b === "string" ? Buffer.from(b, "hex") : b);
export const enumv = (name: string) => xdr.ScVal.scvVec([sym(name)]);
export const none = () => xdr.ScVal.scvVoid();
/** Soroban maps are key-sorted. */
export const map = (o: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(o)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: o[k]! })),
  );

let n = 0;
export const ev = (topics: xdr.ScVal[], data: xdr.ScVal): RawEvent => ({
  id: `evt-${++n}`,
  ledgerClosedAt: "2026-12-01T00:00:00Z",
  topic: topics,
  value: data,
  inSuccessfulContractCall: true,
});

export const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
export const newAddr = () => Keypair.random().publicKey();
export const H = (c: string) => c.repeat(64).slice(0, 64);
