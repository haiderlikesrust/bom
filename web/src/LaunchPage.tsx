import { useMemo, useState } from "react";
import { BuyPanel } from "./BuyPanel";
import {
  Addr, Chip, CoinMark, countdown, Icon, Link, Meter, pct, sol, STATUS, tokens, useNow, usePoll, when,
  type IconName, type LedgerRow, type Launch, type SwapRow, type TxRow,
} from "./lib";

const FLAG_LABEL: Record<string, string> = {
  sell: "Sold before lock",
  unattributed: "Buyer unclear",
  balance_mismatch: "Balance mismatch",
  negative_net: "Took out more than paid",
};

const TX_LABEL: Record<string, string> = {
  placeholder_mint: "Placeholder token created",
  pool_create: "Throw pool created",
  withdraw_propose: "Withdrawal proposed to multisig",
  withdraw: "Liquidity withdrawn to multisig vault",
  launch_propose: "pump.fun launch proposed to multisig",
  pump_launch: "pump.fun coin created, whole curve bought",
  pump_migrate: "Migrated to PumpSwap",
  payout_refund: "Refund batch paid",
  payout_airdrop: "Airdrop batch sent",
  payout_surplus: "Surplus batch paid",
  thaw: "Holder accounts unlocked",
};

type Step = { t: string; d: string; state: "done" | "now" | "todo"; icon: IconName };

function steps(l: Launch): Step[] {
  const s = l.status;
  const refundPath = ["expired", "refunding", "refunded"].includes(s);
  const order = refundPath ? ["live", "expired", "refunding", "refunded"] : ["live", "target_reached", "withdrawn", "launched", "airdropping", "complete"];
  const at = order.indexOf(s);
  const st = (i: number, last = false): Step["state"] => (at > i || (last && at === i) ? "done" : at === i ? "now" : "todo");
  const payout = l.payouts.find((p) => p.kind === (refundPath ? "refund" : "airdrop"));
  const progress = payout ? `${payout.confirmedItems} of ${payout.items} wallets paid` : "";
  if (refundPath) {
    return [
      { t: "Throw open", d: `${l.buyers} wallets bought in`, state: "done", icon: "check" },
      l.abortedReason
        ? { t: "Launch aborted, switched to refunds", d: l.abortedReason, state: st(1), icon: "alert" }
        : { t: "Deadline passed below target", d: `${sol(l.raisedLamports)} of ${sol(l.targetLamports)} SOL raised`, state: st(1), icon: "clock" },
      { t: "Liquidity withdrawn to the multisig and reconciled", d: l.withdrawnLamports ? `${sol(l.withdrawnLamports, 4)} SOL withdrawn, checked against the ledger` : "Needs multisig approval", state: l.withdrawnLamports ? "done" : at >= 1 ? "now" : "todo", icon: "shield" },
      { t: "Every buyer refunded", d: progress || "Each wallet gets back exactly the SOL it paid", state: st(3, true) === "done" ? "done" : s === "refunding" ? "now" : "todo", icon: "undo" },
    ];
  }
  return [
    { t: "Throw open", d: s === "live" ? "Buying is open; tokens lock on receipt" : `${l.buyers} wallets bought in`, state: st(0), icon: "pulse" },
    { t: "Target reached", d: s === "live" ? `Needs ${sol(l.targetLamports)} SOL before the deadline, otherwise everyone is refunded` : `${sol(l.raisedLamports)} SOL raised`, state: st(1), icon: "check" },
    { t: "Liquidity withdrawn to the multisig and reconciled", d: l.withdrawnLamports ? `${sol(l.withdrawnLamports, 4)} SOL withdrawn, checked against the ledger` : "SOL withdrawn must match the ledger or everything halts", state: st(2), icon: "shield" },
    { t: "Real coin launched on pump.fun", d: l.realCoin?.tokensBought ? `${tokens(l.realCoin.tokensBought)} ${l.realCoin.symbol ?? ""} bought: the whole curve` : "Created and the whole curve bought in one transaction", state: st(3), icon: "send" },
    { t: "Airdropped to buyers", d: progress || "Split in proportion to placeholder tokens held", state: st(5, true) === "done" ? "done" : s === "airdropping" || s === "launched" ? "now" : "todo", icon: "check" },
  ];
}

function Ledger({ l, linked }: { l: Launch; linked: boolean }) {
  const [tab, setTab] = useState<"buyers" | "activity" | "txs">("buyers");
  const [q, setQ] = useState("");
  const ledger = usePoll<LedgerRow[]>(`/launches/${l.id}/ledger`, 8000);
  const swaps = usePoll<SwapRow[]>(tab === "activity" ? `/launches/${l.id}/swaps` : null, 8000);
  const txs = usePoll<TxRow[]>(tab === "txs" ? `/launches/${l.id}/txlog` : null, 8000);
  const totalTokens = useMemo(() => (ledger.data ?? []).reduce((a, r) => a + BigInt(r.netTokens), 0n), [ledger.data]);
  const rows = (ledger.data ?? []).filter((r) => r.wallet.toLowerCase().includes(q.trim().toLowerCase()));
  const payoutKind = l.payouts.some((p) => p.kind === "airdrop") ? "airdrop" : "refund";

  return (
    <div className="card">
      <div className="card-head" style={{ flexWrap: "wrap", alignItems: "center" }}>
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === "buyers"} className={tab === "buyers" ? "on" : ""} onClick={() => setTab("buyers")}>Buyer ledger</button>
          <button role="tab" aria-selected={tab === "activity"} className={tab === "activity" ? "on" : ""} onClick={() => setTab("activity")}>Activity</button>
          <button role="tab" aria-selected={tab === "txs"} className={tab === "txs" ? "on" : ""} onClick={() => setTab("txs")}>Operator transactions</button>
        </div>
        {tab === "buyers" && <input className="search" placeholder="Find your wallet" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter by wallet address" />}
      </div>
      <div className="table-wrap"><div className="scroll">
        {tab === "buyers" && (
          <table>
            <thead><tr>
              <th>Wallet</th><th className="r">SOL paid</th><th className="r">Placeholder tokens</th><th className="r">Share</th><th>Tokens</th>
              <th className="r">{payoutKind === "airdrop" ? "Airdrop" : "Refund"}</th><th>Payout transaction</th>
            </tr></thead>
            <tbody>
              {rows.map((r) => {
                const p = r.payouts[payoutKind];
                const share = totalTokens > 0n ? Number((BigInt(r.netTokens) * 100_000n) / totalTokens) / 1000 : 0;
                return (
                  <tr key={r.wallet}>
                    <td><Addr value={r.wallet} linked={linked} /></td>
                    <td className="r">{sol(r.netLamports, 4)}</td>
                    <td className="r">{tokens(r.netTokens)}</td>
                    <td className="r">{share.toFixed(2)}%</td>
                    <td>
                      {r.flags.length > 0
                        ? <span className="chip warn"><Icon name="alert" />{FLAG_LABEL[r.flags[0]!] ?? r.flags[0]}</span>
                        : r.accountState === "frozen" ? <span className="chip plain"><Icon name="lock" />Locked</span>
                        : r.accountState === "thawed" ? <span className="chip plain">Unlocked</span>
                        : <span className="chip info"><Icon name="clock" />Locking</span>}
                    </td>
                    <td className="r">{p ? (payoutKind === "airdrop" ? tokens(p.amount) : `${sol(p.amount, 4)} SOL`) : <span className="muted">–</span>}</td>
                    <td>{p?.signature ? <Addr value={p.signature} kind="tx" linked={linked} /> : p ? <span className="muted">{p.status}</span> : <span className="muted">–</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {tab === "buyers" && ledger.data && rows.length === 0 && <div className="empty">{q ? "No wallet matches that search." : "No buys yet."}</div>}

        {tab === "activity" && (
          <table>
            <thead><tr><th>When</th><th>Wallet</th><th>Type</th><th className="r">SOL</th><th className="r">Tokens</th><th>Transaction</th></tr></thead>
            <tbody>
              {(swaps.data ?? []).map((s) => (
                <tr key={`${s.signature}-${s.eventIndex}`}>
                  <td>{when(s.at)}</td>
                  <td><Addr value={s.wallet} linked={linked} /></td>
                  <td>{s.direction === "buy" ? "Buy" : <span className="chip warn"><Icon name="alert" />Sell</span>}</td>
                  <td className="r">{sol(s.solLamports, 4)}</td>
                  <td className="r">{tokens(s.tokenAmount)}</td>
                  <td><Addr value={s.signature} kind="tx" linked={linked} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {tab === "activity" && swaps.data?.length === 0 && <div className="empty">No swaps yet.</div>}

        {tab === "txs" && (
          <table>
            <thead><tr><th>When</th><th>What</th><th>Transaction</th></tr></thead>
            <tbody>
              {(txs.data ?? []).map((t, i) => (
                <tr key={`${t.signature}-${i}`}>
                  <td>{when(t.at)}</td><td>{TX_LABEL[t.kind] ?? t.kind}</td><td><Addr value={t.signature} kind="tx" linked={linked} n={8} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {tab === "txs" && txs.data?.length === 0 && <div className="empty">No operator transactions yet.</div>}
      </div></div>
    </div>
  );
}

export function LaunchPage({ id }: { id: string }) {
  const { data: l, error } = usePoll<Launch>(`/launches/${id}`, 5000);
  const now = useNow(1000);
  if (error && !l) {
    return <div className="wrap" style={{ paddingTop: 48 }}><div className="banner bad"><Icon name="alert" /><div>{error}</div></div><Link to="/explore">Back to throws</Link></div>;
  }
  if (!l) return <div className="wrap" style={{ paddingTop: 48 }}><p className="muted">Loading…</p></div>;

  const meta = STATUS[l.status] ?? STATUS.draft!;
  const linked = l.cluster !== "simulated";
  const open = l.status === "live";
  const flagCount = l.openFlags.reduce((a, f) => a + f.count, 0);
  const A = l.addresses;

  return (
    <div className="wrap">
      <div className="page-head">
        <Link to="/explore" className="crumb">← All throws</Link>
        <div className="row">
          {l.image && <CoinMark symbol={l.symbol} image={l.image} size="lg" />}
          <h1>{l.name}</h1><span className="sym">{l.symbol}</span><Chip status={l.status} />
        </div>
        <p className="muted" style={{ marginTop: 8 }}>{meta.blurb}</p>
        {(l.description || l.website || l.xUrl) && (
          <div className="about-coin">
            {l.description && <p>{l.description}</p>}
            <div className="links">
              {l.website && <a href={l.website} target="_blank" rel="noreferrer nofollow ugc"><Icon name="globe" />{new URL(l.website).hostname.replace(/^www\./, "")}</a>}
              {l.xUrl && <a href={l.xUrl} target="_blank" rel="noreferrer nofollow ugc"><Icon name="ext" />X</a>}
            </div>
            <span className="by">Text and links are the creator's own and are not checked.</span>
          </div>
        )}
      </div>

      {!linked && (
        <div className="banner info"><Icon name="info" />
          <div><b>Simulated demo data.</b> This launch never happened on chain. Addresses and signatures are made up, explorer links are off, and buying is disabled.</div>
        </div>
      )}
      {l.status === "halted" && (
        <div className="banner bad"><Icon name="alert" />
          <div><b>Halted by a safety check.</b> {l.haltedReason ?? "A reconciliation check failed."} Funds stay where they are until the multisig resolves it.</div>
        </div>
      )}

      <div className="grid cols-2">
        <div className="stack">
          <div className="card">
            <div className="eyebrow">Raised</div>
            <div className="hero-num" style={{ margin: "10px 0 18px" }}>{sol(l.raisedLamports)}<small>of {sol(l.targetLamports)} SOL</small></div>
            <Meter value={pct(l.raisedLamports, l.targetLamports)} label="SOL raised toward target" />
            <div className="meter-scale"><span>{pct(l.raisedLamports, l.targetLamports).toFixed(1)}% of target</span><span>Target fills the whole pump.fun curve</span></div>
            <div className="stats">
              <div className="stat"><div className="k">{open ? "Time left" : "Deadline"}</div><div className="v">{open ? countdown(l.deadline, now) : when(l.deadline)}</div></div>
              <div className="stat"><div className="k">Buyers</div><div className="v">{l.buyers}</div></div>
              <div className="stat"><div className="k">Accounts locked</div><div className="v">{l.frozenAccounts}</div></div>
              <div className="stat"><div className="k">Pool fee</div><div className="v">{(l.poolFeeBps / 100).toFixed(2)}%</div></div>
            </div>
          </div>

          <div className="card">
            <div className="card-head"><h3>Where this throw stands</h3>{open && <span className="muted" style={{ fontSize: 13 }}>Deadline {when(l.deadline)}</span>}</div>
            <div className="timeline">
              {steps(l).map((s) => (
                <div key={s.t} className={`tl ${s.state}`}>
                  <div className="dot"><Icon name={s.state === "done" ? "check" : s.icon} /></div>
                  <div><div className="t">{s.t}</div><div className="d">{s.d}</div></div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="stack">
          <BuyPanel l={l} />

          <div className="card">
            <div className="card-head"><h3>Addresses</h3><Link to="/docs#verify" className="muted">How to verify</Link></div>
            <div className="kv">
              <div><span className="k">Throw pool (Meteora)</span><span className="v"><Addr value={A.pool} linked={linked} /></span></div>
              <div><span className="k">Multisig vault (holds funds)</span><span className="v"><Addr value={A.vault} linked={linked} /></span></div>
              <div><span className="k">Multisig (Squads)</span><span className="v"><Addr value={A.multisig} linked={linked} /></span></div>
              <div><span className="k">Placeholder token</span><span className="v"><Addr value={A.placeholderMint} linked={linked} /></span></div>
              <div><span className="k">Lock authority</span><span className="v"><Addr value={A.freezer} linked={linked} /></span></div>
              {l.creator && <div><span className="k">Opened by</span><span className="v"><Addr value={l.creator} linked={linked} /></span></div>}
              {l.realCoin && <div><span className="k">Real coin ({l.realCoin.symbol})</span><span className="v"><Addr value={l.realCoin.mint} linked={linked} /></span></div>}
              {l.withdrawSignature && <div><span className="k">Withdrawal</span><span className="v"><Addr value={l.withdrawSignature} kind="tx" linked={linked} /></span></div>}
              {l.launchSignature && <div><span className="k">pump.fun launch</span><span className="v"><Addr value={l.launchSignature} kind="tx" linked={linked} /></span></div>}
            </div>
          </div>

          <div className="card">
            <div className="card-head"><h3>Safety checks</h3></div>
            <div className="kv">
              <div>
                <span className="k">Ledger vs withdrawn SOL</span>
                <span className="v">
                  {!l.reconciliation ? <span className="chip plain"><Icon name="clock" />Runs at withdrawal</span>
                    : l.reconciliation.ok ? <span className="chip good"><Icon name="check" />Matched</span>
                    : <span className="chip bad"><Icon name="alert" />Mismatch, halted</span>}
                </span>
              </div>
              {l.reconciliation && (
                <div><span className="k">Difference</span><span className="v num">{l.reconciliation.diff} lamports</span></div>
              )}
              <div>
                <span className="k">Open flags</span>
                <span className="v">{flagCount === 0 ? <span className="chip good"><Icon name="check" />None</span> : <span className="chip warn"><Icon name="alert" />{flagCount} to review</span>}</span>
              </div>
              <div><span className="k">Operator reserve</span><span className="v num">{sol(l.reserveLamports)} SOL</span></div>
              {l.payouts.map((p) => (
                <div key={p.id}><span className="k">{p.kind === "airdrop" ? "Airdrop" : p.kind === "refund" ? "Refund" : "Surplus"} list fingerprint</span><span className="v"><Addr value={p.manifestHash} linked={false} n={6} /></span></div>
              ))}
            </div>
            <p className="fine">The reserve tops up refunds for fees the pool keeps, so buyers are made whole. <Link to="/docs#fees">Details</Link></p>
          </div>
        </div>
      </div>

      <div style={{ marginTop: 18 }}><Ledger l={l} linked={linked} /></div>
    </div>
  );
}
