import { describe, expect, it } from "vitest";
import { curveCostLamports, isqrt, launchBudget, poolPrincipalAfter, poolShape, PUMP_REFERENCE } from "../src/core/curve";
import { proRata } from "../src/payout/manifest";

const SOL = 1_000_000_000n;

describe("pump curve maths", () => {
  it("costs about 85.005 SOL to buy the whole reference curve", () => {
    const cost = curveCostLamports(PUMP_REFERENCE);
    expect(cost).toBeGreaterThan(85n * SOL);
    expect(cost).toBeLessThan(85_010_000_000n);
  });

  it("budget adds pump fees, fixed costs and margin", () => {
    const b = launchBudget({ curve: PUMP_REFERENCE, pumpFeeBps: 125n, fixedCostsLamports: SOL / 10n, marginBps: 20n });
    expect(b.targetLamports).toBe(b.curveCostLamports + b.pumpFeeLamports + b.fixedCostsLamports + b.marginLamports);
    expect(b.targetLamports).toBeGreaterThan(86n * SOL);
    expect(b.targetLamports).toBeLessThan(87n * SOL);
  });

  it("isqrt is exact on large values", () => {
    for (const n of [0n, 1n, 2n, 99n, (1n << 200n) + 12345n, 10n ** 60n]) {
      const r = isqrt(n);
      expect(r * r <= n && (r + 1n) * (r + 1n) > n).toBe(true);
    }
  });
});

describe("meteora range mirrors the pump curve", () => {
  const target = 86_300_000_000n;
  const shape = poolShape(PUMP_REFERENCE, target);

  it("selling out the range collects the target", () => {
    const diff = shape.selloutLamports - target;
    expect(diff <= 0n && diff > -1000n).toBe(true);
    const end = poolPrincipalAfter(shape, shape.placeholderAmount);
    expect((end - target < 0n ? target - end : end - target) < 1000n).toBe(true);
  });

  it("the price ratio across the range equals pump's (about 14.7x)", () => {
    const ratio = Number((shape.sqrtMaxPrice * shape.sqrtMaxPrice * 1000n) / (shape.sqrtMinPrice * shape.sqrtMinPrice)) / 1000;
    const vT1 = PUMP_REFERENCE.virtualTokenReserves - PUMP_REFERENCE.realTokenReserves;
    const expected = Number(PUMP_REFERENCE.virtualTokenReserves) ** 2 / Number(vT1) ** 2;
    expect(Math.abs(ratio - expected) / expected).toBeLessThan(1e-3);
  });

  it("any amount sold costs the pump price scaled by target/curveCost", () => {
    const cost = curveCostLamports(PUMP_REFERENCE);
    for (const pct of [1n, 10n, 37n, 80n, 100n]) {
      const sold = (PUMP_REFERENCE.realTokenReserves * pct) / 100n;
      const pump = curveCostLamports(PUMP_REFERENCE, sold);
      const scaled = (pump * target) / cost;
      const pool = poolPrincipalAfter(shape, sold);
      const err = pool > scaled ? pool - scaled : scaled - pool;
      expect(err < 2000n).toBe(true);
    }
  });
});

describe("pro rata split", () => {
  it("always sums to exactly the total and is deterministic", () => {
    const weights = [
      { wallet: "c", weight: 333n }, { wallet: "a", weight: 333n }, { wallet: "b", weight: 334n }, { wallet: "z", weight: 0n },
    ];
    const items = proRata(1_000_000_007n, weights);
    expect(items.reduce((s, i) => s + i.amount, 0n)).toBe(1_000_000_007n);
    expect(items.map((i) => i.wallet)).toEqual(["a", "b", "c"]);
    expect(proRata(1_000_000_007n, [...weights].reverse())).toEqual(items);
  });

  it("no share differs from the exact ratio by more than one unit", () => {
    const weights = Array.from({ length: 97 }, (_, i) => ({ wallet: `w${String(i).padStart(3, "0")}`, weight: BigInt(i * 7919 + 1) }));
    const total = 793_100_000_000_000n;
    const W = weights.reduce((s, w) => s + w.weight, 0n);
    const items = proRata(total, weights);
    expect(items.reduce((s, i) => s + i.amount, 0n)).toBe(total);
    for (const it of items) {
      const w = weights.find((x) => x.wallet === it.wallet)!.weight;
      const floor = (total * w) / W;
      expect(it.amount === floor || it.amount === floor + 1n).toBe(true);
    }
  });
});
