import { describe, expect, it } from "vitest";
import { decodeEvent } from "../src/events.js";
import { addr, bool, bytes32, enumv, H, i128, map, newAddr, none, sym, u32, u64 } from "./helpers.js";

describe("decodeEvent", () => {
  it("decodes attested with enum kind, bytes and u64", () => {
    const [s, v] = [newAddr(), newAddr()];
    const e = decodeEvent(
      [sym("attested"), addr(s), addr(v)],
      map({ id: u64(7), kind: enumv("MatchPerformance"), score: u32(88), evidence_root: bytes32(H("ab")), expires_at: u64(0) }),
    );
    expect(e).toEqual({
      name: "attested", subject: s, validator: v, id: 7n, kind: "MatchPerformance",
      score: 88, evidenceRoot: H("ab"), expiresAt: 0n,
    });
  });

  it("decodes optional guardian (some / none)", () => {
    const [s, g] = [newAddr(), newAddr()];
    const withG = decodeEvent([sym("profile_registered"), addr(s)], map({ guardian: addr(g), commitment: bytes32(H("01")) }));
    const noG = decodeEvent([sym("profile_registered"), addr(s)], map({ guardian: none(), commitment: bytes32(H("01")) }));
    expect(withG).toMatchObject({ guardian: g });
    expect(noG).toMatchObject({ guardian: null });
  });

  it("decodes i128 stake and unit-enum status", () => {
    const v = newAddr();
    expect(decodeEvent([sym("stake_changed"), addr(v)], map({ stake: i128(12_345_678_901_234_567_890n), active: bool(true) })))
      .toEqual({ name: "stake_changed", validator: v, stake: 12_345_678_901_234_567_890n, active: true });
    expect(decodeEvent([sym("intro_closed"), u64(3)], map({ status: enumv("Declined") })))
      .toEqual({ name: "intro_closed", id: 3n, status: "Declined" });
  });

  it("ignores events it does not know (e.g. token transfers)", () => {
    expect(decodeEvent([sym("transfer"), addr(newAddr())], i128(5n))).toBeNull();
    expect(decodeEvent([], none())).toBeNull();
  });
});
