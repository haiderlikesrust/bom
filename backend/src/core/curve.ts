/**
 * Pump.fun bonding-curve arithmetic and the Meteora DAMM v2 range that mirrors it.
 *
 * All amounts are integers: lamports for SOL, base units (6 decimals) for tokens.
 * Curve parameters are never hardcoded in the launch path; they are read from the
 * live pump.fun Global account. PUMP_REFERENCE is only a documentation snapshot
 * used by tests and as a sanity bound.
 */

export interface PumpCurveParams {
  /** Global.initialVirtualTokenReserves */
  virtualTokenReserves: bigint;
  /** Global.initialVirtualSolReserves */
  virtualSolReserves: bigint;
  /** Global.initialRealTokenReserves: tokens sold on the curve */
  realTokenReserves: bigint;
  /** Global.tokenTotalSupply */
  totalSupply: bigint;
}

export const PUMP_REFERENCE: PumpCurveParams = {
  virtualTokenReserves: 1_073_000_000_000_000n,
  virtualSolReserves: 30_000_000_000n,
  realTokenReserves: 793_100_000_000_000n,
  totalSupply: 1_000_000_000_000_000n,
};

export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;

export function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of negative");
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  // Newton refinement from a float seed.
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y === x || y === x + 1n || y === x - 1n) {
      x = y;
      break;
    }
    x = y;
  }
  while (x * x > n) x -= 1n;
  while ((x + 1n) * (x + 1n) <= n) x += 1n;
  return x;
}

/** SOL needed to buy `tokens` from a fresh curve, before fees (pump rounds up by 1). */
export function curveCostLamports(p: PumpCurveParams, tokens: bigint = p.realTokenReserves): bigint {
  if (tokens <= 0n || tokens > p.realTokenReserves) throw new Error("tokens out of curve range");
  return (tokens * p.virtualSolReserves) / (p.virtualTokenReserves - tokens) + 1n;
}

export function feeLamports(amount: bigint, feeBps: bigint): bigint {
  return ceilDiv(amount * feeBps, BPS);
}

export interface LaunchBudgetInput {
  curve: PumpCurveParams;
  /** protocol + creator fee on bonding-curve buys, in bps (125 = 1.25%) */
  pumpFeeBps: bigint;
  /** rent, Jito tips, account creation: paid from the vault at launch */
  fixedCostsLamports: bigint;
  /** safety margin on top, in bps of the curve cost */
  marginBps: bigint;
}

export interface LaunchBudget {
  curveCostLamports: bigint;
  pumpFeeLamports: bigint;
  fixedCostsLamports: bigint;
  marginLamports: bigint;
  /** principal (pool fees excluded) the presale must collect */
  targetLamports: bigint;
}

export function launchBudget(i: LaunchBudgetInput): LaunchBudget {
  const cost = curveCostLamports(i.curve);
  const fee = feeLamports(cost, i.pumpFeeBps);
  const margin = feeLamports(cost, i.marginBps);
  return {
    curveCostLamports: cost,
    pumpFeeLamports: fee,
    fixedCostsLamports: i.fixedCostsLamports,
    marginLamports: margin,
    targetLamports: cost + fee + i.fixedCostsLamports + margin,
  };
}

const Q64 = 1n << 64n;

export interface PoolShape {
  /** placeholder tokens deposited single-sided: 1:1 with the curve's real token reserves */
  placeholderAmount: bigint;
  /** Q64.64 sqrt price bounds, token B (lamports) per token A (placeholder base unit) */
  sqrtMinPrice: bigint;
  sqrtMaxPrice: bigint;
  /** principal collected when the range is fully bought, by the same integer maths */
  selloutLamports: bigint;
}

/**
 * A concentrated constant-product range [Pmin, Pmax] holding only token A at
 * Pmin is the same curve as pump.fun's virtual-reserve x*y=k. We scale every
 * price by selloutLamports / curveCost so that buying the whole range collects
 * `selloutLamports` instead of the bare curve cost.
 */
export function poolShape(curve: PumpCurveParams, selloutLamports: bigint): PoolShape {
  const cost = curveCostLamports(curve);
  if (selloutLamports < cost) throw new Error("sellout below curve cost");
  const vT0 = curve.virtualTokenReserves;
  const vS0 = curve.virtualSolReserves;
  const vT1 = vT0 - curve.realTokenReserves;
  // price = (vS/vT) * (sellout/cost); at the end vS1 = vS0*vT0/vT1.
  // sqrtQ64 = sqrt(priceNum * 2^128 / priceDen)
  const sqrtMin = isqrt((vS0 * selloutLamports * Q64 * Q64) / (vT0 * cost));
  const sqrtMax = isqrt((vS0 * vT0 * selloutLamports * Q64 * Q64) / (vT1 * vT1 * cost));
  // L such that tokenA = L*(1/sqrtMin - 1/sqrtMax); tokenB at sellout = L*(sqrtMax - sqrtMin)
  // => tokenB = tokenA * sqrtMin * sqrtMax / 2^128
  const sellout = (curve.realTokenReserves * sqrtMin * sqrtMax) / (Q64 * Q64);
  return {
    placeholderAmount: curve.realTokenReserves,
    sqrtMinPrice: sqrtMin,
    sqrtMaxPrice: sqrtMax,
    selloutLamports: sellout,
  };
}

/** Principal collected after `sold` placeholder tokens have left the pool. */
export function poolPrincipalAfter(shape: PoolShape, sold: bigint): bigint {
  if (sold < 0n || sold > shape.placeholderAmount) throw new Error("sold out of range");
  if (sold === 0n) return 0n;
  // Work in virtual reserves: x0 = L/sqrtMin, y0 = L*sqrtMin, with
  // L = A * sqrtMin*sqrtMax / (sqrtMax - sqrtMin) (all Q64 factors cancel in the ratio).
  const a = shape.placeholderAmount;
  const d = shape.sqrtMaxPrice - shape.sqrtMinPrice;
  const x0Num = a * shape.sqrtMaxPrice; // x0 = x0Num / d
  // y = y0 * sold / (x0 - sold), y0 = x0 * Pmin
  const pMinNum = shape.sqrtMinPrice * shape.sqrtMinPrice; // / 2^128
  const num = x0Num * pMinNum * sold;
  const den = (x0Num - sold * d) * Q64 * Q64;
  return num / den;
}

/** "1.5" SOL -> lamports, without floats. */
export function solToLamports(v: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,9}))?$/.exec(v.trim());
  if (!m) throw new Error(`not a SOL amount: ${v}`);
  return BigInt(m[1]!) * LAMPORTS_PER_SOL + BigInt((m[2] ?? "").padEnd(9, "0"));
}

export function lamportsToSol(l: bigint, dp = 4): string {
  const neg = l < 0n;
  const v = neg ? -l : l;
  const whole = v / LAMPORTS_PER_SOL;
  const frac = (v % LAMPORTS_PER_SOL).toString().padStart(9, "0").slice(0, dp);
  return `${neg ? "-" : ""}${whole}${dp > 0 ? "." + frac : ""}`;
}
