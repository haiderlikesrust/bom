import { useState } from "react";
import { BRAND } from "./brand";
import { Chip, CoinMark, countdown, Icon, Link, Meter, pct, sol, STATUS, useNow, usePoll, type IconName, type Launch } from "./lib";

const BONDED = ["launched", "airdropping", "complete"];
const sum = (xs: string[]) => xs.reduce((a, x) => a + BigInt(x), 0n).toString();

function LaunchCard({ l, now }: { l: Launch; now: number }) {
  const open = l.status === "live";
  const p = pct(l.raisedLamports, l.targetLamports);
  return (
    <Link to={`/launch/${l.id}`} className="card launch-card">
      <div className="top">
        <div className="who"><CoinMark symbol={l.symbol} image={l.image} /><div><div className="name">{l.name}</div><div className="sym">{l.symbol}</div></div></div>
        <Chip status={l.status} />
      </div>
      <div className="big num">{sol(l.raisedLamports)}<small>of {sol(l.targetLamports)} SOL</small></div>
      <Meter value={p} thin label={`${l.name} raised`} />
      <div className="foot">
        <span>{p.toFixed(0)}% · {l.buyers} buyer{l.buyers === 1 ? "" : "s"}</span>
        <span>{open ? `${countdown(l.deadline, now)} left` : (STATUS[l.status]?.label ?? l.status)}</span>
      </div>
    </Link>
  );
}

/** The hero's right-hand side: the throw that is open now, or the two outcomes when none is. */
function Featured({ l, now }: { l: Launch | undefined; now: number }) {
  if (!l) {
    return (
      <div className="card featured">
        <div className="eyebrow">Every launch ends one of two ways</div>
        <div className="mini-outcome good"><Icon name="send" /><div><b>Target reached</b><span>The real coin launches and is airdropped to buyers.</span></div></div>
        <div className="mini-outcome warm"><Icon name="undo" /><div><b>Target missed</b><span>Every buyer gets back exactly the SOL they paid.</span></div></div>
      </div>
    );
  }
  const p = pct(l.raisedLamports, l.targetLamports);
  return (
    <Link to={`/launch/${l.id}`} className="card featured launch-card">
      <div className="top">
        <div className="who"><CoinMark symbol={l.symbol} image={l.image} /><div><div className="name">{l.name}</div><div className="sym">{l.symbol}</div></div></div>
        <span className="chip info"><span className="live-dot" />Open now</span>
      </div>
      <div className="hero-num">{sol(l.raisedLamports)}<small>of {sol(l.targetLamports)} SOL</small></div>
      <div style={{ margin: "16px 0 8px" }}><Meter value={p} label={`${l.name} raised`} /></div>
      <div className="meter-scale"><span>{p.toFixed(1)}% of target</span><span>{l.buyers} buyers</span></div>
      <div className="featured-foot">
        <div><div className="k">Time left</div><div className="v num">{countdown(l.deadline, now)}</div></div>
        <div><div className="k">If it falls short</div><div className="v">Full refund</div></div>
        <span className="btn primary">View throw<Icon name="arrow" /></span>
      </div>
    </Link>
  );
}

const FEATURES: { icon: IconName; title: string; body: string }[] = [
  { icon: "shield", title: "Multisig custody", body: "SOL sits in the pool, then in a multisig vault. Moving it takes at least two signers. No single key can." },
  { icon: "lock", title: "Locked on arrival", body: "Placeholder tokens are frozen seconds after you buy, so nobody can dump them and drain what buyers paid." },
  { icon: "list", title: "A public ledger", body: "Every wallet, every SOL paid and every refund or airdrop transaction is listed on the launch page." },
  { icon: "check", title: "Checked before payout", body: "SOL withdrawn must match the ledger to within a few lamports. If it does not, everything halts." },
];

export function Home() {
  const { data, error } = usePoll<Launch[]>("/launches", 8000);
  const now = useNow(1000);
  const [filter, setFilter] = useState<"all" | "open" | "done">("all");
  const launches = data ?? [];
  const simulated = launches.some((l) => l.cluster === "simulated");
  const live = launches.find((l) => l.status === "live");
  const shown = launches.filter((l) => filter === "all" || (filter === "open") === (l.status === "live"));

  const raised = sum(launches.map((l) => l.raisedLamports));
  const refunded = sum(launches.flatMap((l) => l.payouts.filter((p) => p.kind === "refund").map((p) => p.total)));
  const bonded = launches.filter((l) => BONDED.includes(l.status)).length;
  const buyers = launches.reduce((a, l) => a + l.buyers, 0);

  return (
    <>
      <section className="hero-band">
        <div className="wrap hero2">
          <div>
            <h1>It bonds, or you get <em>every SOL</em> back.</h1>
            <p className="lede">
              Every launch here is a throw: a locked round with a target and one hour on the clock. If it raises enough to fill the whole pump.fun bonding curve within the hour, the real
              coin launches and is airdropped to you. If it does not, you are refunded exactly the SOL you paid.
            </p>
            <div className="cta">
              <a className="btn primary lg" href="#launches">See open throws<Icon name="arrow" /></a>
              <Link className="btn ghost lg" to="/launch"><Icon name="plus" />Launch a throw</Link>
            </div>
            <ul className="trust">
              <li><Icon name="check" />Multisig custody</li>
              <li><Icon name="check" />No custom contract</li>
              <li><Icon name="check" />Public ledger</li>
            </ul>
          </div>
          <div className="hero-side"><Featured l={live} now={now} /></div>
        </div>
      </section>

      <div className="wrap">
        {launches.length > 0 && (
          <section className="statband card" aria-label="Totals across throws">
            <div><div className="v num">{sol(raised, 1)}<small>SOL</small></div><div className="k">Raised across throws</div></div>
            <div><div className="v num">{sol(refunded, 1)}<small>SOL</small></div><div className="k">Refunded to buyers</div></div>
            <div><div className="v num">{bonded}</div><div className="k">Throws bonded</div></div>
            <div><div className="v num">{buyers}</div><div className="k">Buyers</div></div>
            {simulated && <span className="chip plain statband-note"><Icon name="info" />Simulated demo data</span>}
          </section>
        )}

        <section className="sec">
          <div className="sec-head">
            <div className="eyebrow">Two endings, both decided up front</div>
            <h2>One throw. It launches, or it comes back.</h2>
          </div>
          <div className="grid outcomes">
            <div className="outcome good">
              <div className="badge"><Icon name="send" /></div>
              <h3>Target reached</h3>
              <p>The pool fills before the deadline.</p>
              <ul>
                <li><Icon name="check" />The whole pump.fun curve is bought in one transaction</li>
                <li><Icon name="check" />The real coin is airdropped in proportion to what you bought</li>
                <li><Icon name="check" />SOL left over from the raise is returned</li>
              </ul>
            </div>
            <div className="outcome warm">
              <div className="badge"><Icon name="undo" /></div>
              <h3>Target missed</h3>
              <p>The deadline passes below target.</p>
              <ul>
                <li><Icon name="check" />All SOL is withdrawn to the multisig vault</li>
                <li><Icon name="check" />It is checked against the public ledger</li>
                <li><Icon name="check" />You are sent exactly the SOL you paid, pool fee included</li>
              </ul>
            </div>
          </div>
        </section>

        <section className="sec">
          <div className="sec-head">
            <div className="eyebrow">How it works</div>
            <h2>Three steps, nothing to claim.</h2>
          </div>
          <div className="grid cols-3 flow">
            <div className="flow-step"><span className="n">1</span><h4>Buy the locked placeholder</h4><p>You buy a placeholder token from a Meteora pool. It is a receipt for your place in the launch, and it locks as soon as it lands.</p></div>
            <div className="flow-step"><span className="n">2</span><h4>The pool fills, or the clock runs out</h4><p>The throw ends the moment the target is reached, or when its hour is up. Watch the raise and the full ledger live.</p></div>
            <div className="flow-step"><span className="n">3</span><h4>Airdrop or refund arrives</h4><p>The real coin, or your SOL, is sent to the wallet that bought. You never have to sign or claim anything.</p></div>
          </div>
        </section>

        <section className="sec" id="launches">
          <div className="sec-head row">
            <div>
              <div className="eyebrow">Throws</div>
              <h2>Open and past throws</h2>
            </div>
            <div className="tabs" role="tablist" aria-label="Filter throws">
              {(["all", "open", "done"] as const).map((f) => (
                <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>
                  {f === "all" ? "All" : f === "open" ? "Open" : "Finished"}
                </button>
              ))}
            </div>
          </div>
          {error && !data && <div className="banner bad"><Icon name="alert" /><div>Could not reach the status API: {error}</div></div>}
          {data && shown.length === 0 && (
            <div className="card empty">
              {filter === "open" ? "No throw is open right now." : "No throws yet."} <Link to="/launch">Launch one</Link>
            </div>
          )}
          <div className="grid cols-3">
            {shown.map((l) => <LaunchCard key={l.id} l={l} now={now} />)}
          </div>
        </section>

        <section className="sec">
          <div className="sec-head">
            <div className="eyebrow">Why it holds up</div>
            <h2>Built so no one has to be trusted alone.</h2>
          </div>
          <div className="grid features">
            {FEATURES.map((f) => (
              <div key={f.title} className="feature">
                <div className="badge"><Icon name={f.icon} /></div>
                <h4>{f.title}</h4>
                <p>{f.body}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="cta-band">
          <div>
            <h2>Read exactly how it works, including what can go wrong.</h2>
            <p>{BRAND.name} uses no custom contract, so refunds are carried out by multisig signers following a public ledger. The docs cover custody, fees, checks and risks in plain language.</p>
          </div>
          <div className="cta">
            <Link className="btn light lg" to="/docs">Read the docs<Icon name="arrow" /></Link>
            <Link className="btn outline lg" to="/docs#risks">See the risks</Link>
          </div>
        </section>
      </div>
    </>
  );
}
