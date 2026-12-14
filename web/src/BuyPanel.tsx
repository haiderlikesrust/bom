import { useState } from "react";
import { Addr, api, Icon, Link, sol, tokens, type Launch } from "./lib";

interface Provider {
  publicKey?: { toString(): string } | null;
  connect(): Promise<{ publicKey: { toString(): string } }>;
  signAndSendTransaction(tx: unknown): Promise<{ signature: string }>;
}

interface Quote { transaction: string; expectedTokens: string; minTokens: string; spendLamports: string; slippageBps: number }

/** The injected wallet, if the visitor has one. Nothing is requested from it until they press Connect. */
function findProvider(): Provider | null {
  const w = window as unknown as { phantom?: { solana?: Provider }; solflare?: Provider; backpack?: Provider; solana?: Provider };
  return w.phantom?.solana ?? w.solflare ?? w.backpack ?? w.solana ?? null;
}

function toLamports(v: string): bigint | null {
  const m = /^(\d+)(?:\.(\d{1,9}))?$/.exec(v.trim());
  return m ? BigInt(m[1]!) * 1_000_000_000n + BigInt((m[2] ?? "").padEnd(9, "0")) : null;
}

export function BuyPanel({ l }: { l: Launch }) {
  const [amount, setAmount] = useState("0.5");
  const [wallet, setWallet] = useState<string | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  const simulated = l.cluster === "simulated";
  const open = l.status === "live" && new Date(l.deadline).getTime() > Date.now();
  const lamports = toLamports(amount);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError((e as Error).message || "Something went wrong"); } finally { setBusy(false); }
  };

  const connect = () => run(async () => {
    const p = findProvider();
    if (!p) throw new Error("No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, then reload.");
    setWallet((await p.connect()).publicKey.toString());
  });

  const review = () => run(async () => {
    if (!wallet || lamports === null) throw new Error("Enter an amount in SOL");
    setSent(null);
    setQuote(await api<Quote>(`/launches/${l.id}/buy-tx`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet, lamports: lamports.toString() }),
    }));
  });

  const sign = () => run(async () => {
    const p = findProvider();
    if (!p || !quote) throw new Error("Wallet not connected");
    const { Buffer } = await import("buffer");
    (globalThis as { Buffer?: unknown }).Buffer ??= Buffer;
    const { VersionedTransaction } = await import("@solana/web3.js");
    const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(quote.transaction), (c) => c.charCodeAt(0)));
    const { signature } = await p.signAndSendTransaction(tx);
    setSent(signature);
    setQuote(null);
  });

  if (!open) {
    return (
      <div className="card">
        <h3>Throw closed</h3>
        <p className="muted" style={{ marginTop: 8, fontSize: 14 }}>
          This throw is no longer taking buys. The ledger below shows what every wallet paid and what it received back.
        </p>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-head"><h3>Join the throw</h3><span className="chip plain"><Icon name="lock" />Locked until outcome</span></div>
      <label className="field">
        <input inputMode="decimal" value={amount} aria-label="Amount in SOL" disabled={simulated}
          onChange={(e) => { setAmount(e.target.value.replace(",", ".")); setQuote(null); }} />
        <span className="unit">SOL</span>
      </label>
      <div className="quick">
        {["0.1", "0.5", "1", "5"].map((v) => (
          <button key={v} disabled={simulated} onClick={() => { setAmount(v); setQuote(null); }}>{v}</button>
        ))}
      </div>

      {quote && (
        <div className="kv" style={{ marginBottom: 16 }}>
          <div><span className="k">You pay</span><span className="v num">{sol(quote.spendLamports, 4)} SOL</span></div>
          <div><span className="k">You receive about</span><span className="v num">{tokens(quote.expectedTokens)} {l.symbol}-LOCK</span></div>
          <div><span className="k">At least</span><span className="v num">{tokens(quote.minTokens)} (max {quote.slippageBps / 100}% slippage)</span></div>
        </div>
      )}

      {simulated ? <button className="btn primary block" disabled>Buying is off in the demo</button>
        : !wallet ? <button className="btn primary block" disabled={busy} onClick={connect}>Connect wallet</button>
        : !quote ? <button className="btn primary block" disabled={busy || lamports === null} onClick={review}>{busy ? "Preparing…" : "Review buy"}</button>
        : <button className="btn primary block" disabled={busy} onClick={sign}>{busy ? "Waiting for wallet…" : "Sign in wallet"}</button>}

      {wallet && <p className="fine">Connected: <Addr value={wallet} /></p>}
      {error && <div className="banner bad" style={{ margin: "14px 0 0" }}><Icon name="alert" /><div>{error}</div></div>}
      {sent && (
        <div className="banner good" style={{ margin: "14px 0 0" }}>
          <Icon name="check" />
          <div><b>Buy sent.</b> It appears in the ledger once confirmed, and your tokens lock within seconds. <Addr value={sent} kind="tx" /></div>
        </div>
      )}

      <div className="fine">
        <ul>
          <li>Refunds and airdrops go to the wallet that buys. Use a wallet you control, not an exchange.</li>
          <li>If the pool is nearly full, only the part that fits is spent.</li>
          <li>Never sign a buy with unlimited slippage. <Link to="/docs#buying">Why</Link></li>
        </ul>
      </div>
    </div>
  );
}
