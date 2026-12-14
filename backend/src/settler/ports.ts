import type { PayoutExecutor } from "../payout/engine";
import type { PayoutRun } from "../payout/manifest";

/** The two treasury transactions a throw has at most one of each of. */
export type TreasuryTxKey = "withdrawTx" | "launchTx";

export type Launch = Record<string, any>;

/**
 * Everything the settler needs from the chain. The settler decides what a
 * throw's next step is; this does the step. Every sending method is at most
 * once: calling it again after a crash returns what the first call did.
 */
export interface SettleChain {
  /** Address of the treasury wallet this settler signs for. */
  readonly treasury: string;
  /**
   * Reads new pool transactions into the ledger. True once the ledger holds
   * every pool transaction up to and including `through`.
   */
  catchUp(l: Launch, through?: string): Promise<boolean>;
  /** SOL the treasury's position would return right now. */
  withdrawable(l: Launch): Promise<bigint>;
  /**
   * The signature of an earlier withdrawal or launch that landed, or null when
   * there was none or it provably never will. Throws AttemptInFlight while one
   * could still land.
   */
  landed(l: Launch, key: TreasuryTxKey): Promise<string | null>;
  withdraw(l: Launch): Promise<string>;
  /** SOL a confirmed withdrawal brought into the treasury. */
  withdrawn(l: Launch, signature: string): Promise<bigint>;
  /** Creates the coin and buys its curve. Throws LaunchUnaffordable when the throw cannot pay for it. */
  launch(l: Launch): Promise<string>;
  launched(l: Launch, signature: string): Promise<{ signature: string; mint: string; tokens: bigint; costLamports: bigint }>;
  /** Moves the finished curve to PumpSwap. Optional: anyone can do it later. */
  migrate(l: Launch): Promise<string | null>;
  executor(run: PayoutRun): Promise<PayoutExecutor>;
  /** Lamports the treasury spent across these confirmed transactions. */
  spent(signatures: string[]): Promise<bigint>;
}
