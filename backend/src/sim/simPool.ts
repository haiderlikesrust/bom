import { ceilDiv, type PoolShape } from "../core/curve";
import type { SwapRecord } from "../ledger/ledger";

/**
 * An integer model of the Meteora DAMM v2 range used for the presale: single
 * sided, fees charged in SOL on both directions, protocol share skimmed from
 * every fee. It emits the same SwapRecord the watcher derives from chain, so
 * the ledger, reconciliation and payout code run unchanged against it. Used by
 * the scenario tests and by the local demo; never by production paths.
 */
export class SimPool {
  private x: bigint; // virtual placeholder reserve
  private y: bigint; // virtual SOL reserve
  private readonly y0: bigint;
  remaining: bigint;
  lpFees = 0n;
  protocolFees = 0n;
  private seq = 0;
  slot = 1000;
  liquidityRemoved = false;
  readonly frozen = new Set<string>();

  constructor(readonly shape: PoolShape, readonly feeBps: bigint, readonly protocolSharePct = 20n) {
    const d = shape.sqrtMaxPrice - shape.sqrtMinPrice;
    this.x = (shape.placeholderAmount * shape.sqrtMaxPrice) / d;
    this.y = (this.x * shape.sqrtMinPrice * shape.sqrtMinPrice) >> 128n;
    this.y0 = this.y;
    this.remaining = shape.placeholderAmount;
  }

  /** SOL held as liquidity (fees excluded). */
  get principal(): bigint {
    return this.y - this.y0;
  }

  get soldOut(): boolean {
    return this.remaining === 0n;
  }

  private splitFee(fee: bigint): { lp: bigint; protocol: bigint } {
    const protocol = (fee * this.protocolSharePct) / 100n;
    return { lp: fee - protocol, protocol };
  }

  private next(wallet: string): { signature: string; slot: number; tokenAccount: string } {
    this.seq += 1;
    this.slot += 2;
    return { signature: `sim${String(this.seq).padStart(6, "0")}`, slot: this.slot, tokenAccount: `ata:${wallet}` };
  }

  /**
   * Buy with up to `solIn` lamports (pool fee included). Like a partial-fill
   * swap, it stops at the top of the range and only charges for what it filled.
   * Returns null when the pool has nothing left to sell.
   */
  buy(wallet: string, solIn: bigint): SwapRecord | null {
    if (this.liquidityRemoved) throw new Error("pool has no liquidity");
    if (this.remaining === 0n || solIn <= 0n) return null;
    let fee = ceilDiv(solIn * this.feeBps, 10_000n);
    let net = solIn - fee;
    let out = (this.x * net) / (this.y + net);
    if (out >= this.remaining) {
      out = this.remaining;
      net = ceilDiv(this.y * out, this.x - out);
      const gross = ceilDiv(net * 10_000n, 10_000n - this.feeBps);
      fee = gross - net;
    }
    if (out === 0n) return null;
    this.x -= out;
    this.y += net;
    this.remaining -= out;
    const { lp, protocol } = this.splitFee(fee);
    this.lpFees += lp;
    this.protocolFees += protocol;
    const m = this.next(wallet);
    return {
      ...m, eventIndex: 0, blockTime: 1_700_000_000 + m.slot, wallet, direction: "buy",
      solLamports: net + fee, tokenAmount: out, lpFeeLamports: lp, protocolFeeLamports: protocol, referralFeeLamports: 0n,
    };
  }

  /** A sell that slipped in before the freeze. Throws if the account is frozen. */
  sell(wallet: string, tokens: bigint): SwapRecord {
    if (this.liquidityRemoved) throw new Error("pool has no liquidity");
    if (this.frozen.has(wallet)) throw new Error("account is frozen");
    const grossOut = (this.y * tokens) / (this.x + tokens);
    if (grossOut > this.principal) throw new Error("not enough SOL in pool");
    const fee = ceilDiv(grossOut * this.feeBps, 10_000n);
    this.x += tokens;
    this.y -= grossOut;
    this.remaining += tokens;
    const { lp, protocol } = this.splitFee(fee);
    this.lpFees += lp;
    this.protocolFees += protocol;
    const m = this.next(wallet);
    return {
      ...m, eventIndex: 0, blockTime: 1_700_000_000 + m.slot, wallet, direction: "sell",
      solLamports: grossOut - fee, tokenAmount: tokens, lpFeeLamports: lp, protocolFeeLamports: protocol, referralFeeLamports: 0n,
    };
  }

  freeze(wallet: string): void {
    this.frozen.add(wallet);
  }

  /** The treasury removes all liquidity and claims LP fees. `dust` models pool rounding. */
  withdrawAll(dust = 0n): bigint {
    if (this.liquidityRemoved) throw new Error("already withdrawn");
    this.liquidityRemoved = true;
    return this.principal + this.lpFees - dust;
  }
}
