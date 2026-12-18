import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import { Addr, api, ApiError, CoinMark, Icon, Link, Meter, navigate, sol, usePoll, type Launch as Throw, type SiteConfig } from "./lib";

interface Signer {
  connect(): Promise<{ publicKey: { toString(): string } }>;
  signTransaction<T>(tx: T): Promise<T>;
  /** One approval for several transactions. Most wallets have it; without it they are approved one by one. */
  signAllTransactions?<T>(txs: T[]): Promise<T[]>;
}

interface Terms { targetLamports: string; bondLamports: string; durationMinutes: number; poolFeeBps: number }
type Progress = { id: string; done: true } | { id: string; done: false; token?: string; transactions: { step: "mint" | "pool"; transaction: string }[] };
/** Where the creator is in the launch: which of the four steps is happening now. */
type Stage = "form" | "preparing" | "sign-mint" | "send-mint" | "sign-pool" | "send-pool" | "listed";

const MAX_IMAGE = 2 * 1024 * 1024;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const DRAFT_KEY = "boomerang:draft";
const STEP_AT: Record<Stage, number> = { form: -1, preparing: 0, "sign-mint": 0, "send-mint": 0, "sign-pool": 1, "send-pool": 2, listed: 4 };

function findSigner(): Signer | null {
  const w = window as unknown as { phantom?: { solana?: Signer }; solflare?: Signer; backpack?: Signer; solana?: Signer };
  return w.phantom?.solana ?? w.solflare ?? w.backpack ?? w.solana ?? null;
}

const duration = (minutes: number) => (minutes % 60 === 0 ? `${minutes / 60} hour${minutes === 60 ? "" : "s"}` : `${minutes} minutes`);
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** `token` proves to the server that this browser started the draft; nobody else can continue or change it. */
function readDraft(): { id: string; name: string; symbol: string; token?: string } | null {
  try {
    return JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "null");
  } catch {
    return null;
  }
}

export function Launch() {
  const cfg = usePoll<SiteConfig>("/config", 300_000).data;
  const enabled = cfg?.launch.enabled ?? false;
  const terms = usePoll<Terms>(enabled ? "/throws/terms" : null, 30_000).data;
  const minutes = cfg?.launch.durationMinutes ?? 60;
  // Without live terms (the demo), the latest throw's target is a fair guide to the next one's.
  const recent = usePoll<Throw[]>(enabled || !cfg ? null : "/launches", 120_000).data?.[0]?.targetLamports;
  const target = terms ? `${sol(terms.targetLamports)} SOL` : recent ? `About ${sol(recent)} SOL` : "pump.fun's live price for the whole curve";

  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [website, setWebsite] = useState("");
  const [xUrl, setXUrl] = useState("");
  const [image, setImage] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [wallet, setWallet] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("form");
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(readDraft);
  const file = useRef<HTMLInputElement>(null);

  const busy = stage !== "form";
  // Leaving mid-launch is recoverable, but worth a warning: the token may exist without its pool yet.
  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  const takeImage = (f: File | undefined) => {
    setError(null);
    if (!f) return;
    if (!IMAGE_TYPES.includes(f.type)) return setError("The image must be a PNG, JPEG, GIF or WebP file.");
    if (f.size > MAX_IMAGE) return setError("The image is too large (2 MB at most).");
    const r = new FileReader();
    r.onload = () => setImage(String(r.result));
    r.readAsDataURL(f);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (!busy) takeImage(e.dataTransfer.files[0]);
  };

  /**
   * Gets every transaction of the current step approved, then hands them back together. The token and the pool are
   * approved before either is sent, so the server can send them back to back: nobody gets a pause between the two
   * in which to create the pool first.
   */
  const carry = async (signer: Signer, start: Progress) => {
    const { Buffer } = await import("buffer");
    (globalThis as { Buffer?: unknown }).Buffer ??= Buffer;
    const { VersionedTransaction } = await import("@solana/web3.js");
    let p = start;
    while (!p.done) {
      const steps = p.transactions.map((t) => t.step);
      const txs = p.transactions.map((t) => VersionedTransaction.deserialize(Uint8Array.from(atob(t.transaction), (c) => c.charCodeAt(0))));
      setStage(steps[0] === "mint" ? "sign-mint" : "sign-pool");
      let signed: typeof txs = [];
      if (txs.length > 1 && signer.signAllTransactions) signed = await signer.signAllTransactions(txs);
      else {
        for (let i = 0; i < txs.length; i++) {
          if (i > 0) setStage("sign-pool");
          signed.push(await signer.signTransaction(txs[i]!));
        }
      }
      setStage(steps.includes("pool") ? "send-pool" : "send-mint");
      p = await api<Progress>(`/throws/${p.id}/submit`, post({ transactions: signed.map((t) => Buffer.from(t.serialize()).toString("base64")) }));
    }
    localStorage.removeItem(DRAFT_KEY);
    setStage("listed");
    navigate(`/launch/${p.id}`);
  };

  const attempt = async (work: (signer: Signer, wallet: string) => Promise<void>) => {
    setError(null);
    try {
      const signer = findSigner();
      if (!signer) throw new Error("No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, then reload.");
      const w = (await signer.connect()).publicKey.toString();
      setWallet(w);
      await work(signer, w);
    } catch (e) {
      setError((e as Error).message || "Something went wrong");
      setDraft(readDraft());
      setStage("form");
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!image) return setError("Add an image for the coin.");
    void attempt(async (signer, w) => {
      setStage("preparing");
      const p = await api<Progress>("/throws", post({ wallet: w, name, symbol, description, website, xUrl, image }));
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ id: p.id, name: name.trim(), symbol: symbol.trim().toUpperCase(), token: p.done ? undefined : p.token }));
      await carry(signer, p);
    });
  };

  const resume = () => attempt(async (signer) => {
    setStage("preparing");
    try {
      await carry(signer, await api<Progress>(`/throws/${draft!.id}/next`, post({ token: draft!.token })));
    } catch (e) {
      // Only when the server says nothing of this draft reached the chain is it dropped. Any other failure (a busy
      // network, a transaction still confirming) leaves it here to continue: its token may already exist.
      if (e instanceof ApiError && e.code === "draft_gone") localStorage.removeItem(DRAFT_KEY);
      throw e;
    }
  });
  const discard = () => { localStorage.removeItem(DRAFT_KEY); setDraft(null); setError(null); };

  const ticker = symbol.trim().replace(/^\$/, "").toUpperCase();
  const at = STEP_AT[stage];
  const state = (i: number) => (at > i ? "done" : at === i ? "now" : "todo");
  const label =
    stage === "preparing" ? "Preparing…"
    : stage === "sign-mint" ? "Approve the token and the pool in your wallet"
    : stage === "send-mint" ? "Creating the locked token…"
    : stage === "sign-pool" ? "Approve the pool in your wallet"
    : stage === "send-pool" ? "Creating the token and its pool, then checking them…"
    : stage === "listed" ? "Opening your throw…"
    : wallet ? "Launch throw" : "Connect wallet and launch";

  return (
    <div className="wrap">
      <div className="page-head">
        <div className="eyebrow">Launch</div>
        <h1 style={{ marginTop: 10 }}>Launch a throw</h1>
        <p className="muted" style={{ marginTop: 8, maxWidth: 640 }}>
          Your coin gets {duration(minutes)} to raise enough SOL to buy the whole pump.fun bonding curve. If it does, the coin launches already bonded and
          goes to the buyers. If it does not, every buyer is refunded and nothing launches.
        </p>
      </div>

      {cfg && !enabled && (
        <div className="banner info"><Icon name="info" />
          <div>
            {cfg.launch.reason === "demo"
              ? <><b>Launching is off in the demo.</b> This site is showing simulated data. You can fill in the form to see how it works, but nothing will be created.</>
              : <><b>Launching is not switched on yet.</b> The treasury wallet has not been set up on this site.</>}
          </div>
        </div>
      )}
      {draft && !busy && enabled && (
        <div className="banner warn"><Icon name="clock" />
          <div>
            <b>You have an unfinished throw: {draft.name} ({draft.symbol}).</b> Its token may already exist without a pool. Continue to finish it, using the same wallet.
            <div className="banner-actions">
              <button className="btn primary" onClick={resume}>Continue</button>
              <button className="btn ghost" onClick={discard}>Discard</button>
            </div>
          </div>
        </div>
      )}

      <div className="grid cols-2">
        <form className="card launch-form" onSubmit={submit}>
          <fieldset disabled={busy}>
            <div className="form-top">
              <div className={`drop${over ? " over" : ""}${image ? " has" : ""}`}
                onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={onDrop}>
                {image ? <img src={image} alt="Coin image preview" /> : <span className="drop-hint"><Icon name="image" />Image</span>}
                <input ref={file} type="file" accept={IMAGE_TYPES.join(",")} aria-label="Coin image"
                  onChange={(e) => { takeImage(e.target.files?.[0]); e.target.value = ""; }} />
              </div>
              <div className="form-col">
                <label className="lbl">Name
                  <input className="input" value={name} maxLength={32} required placeholder="Sunbird" onChange={(e) => setName(e.target.value)} />
                </label>
                <label className="lbl">Ticker
                  <input className="input mono-in" value={symbol} maxLength={10} required pattern="\$?[A-Za-z0-9]{2,10}" title="2 to 10 letters or digits" placeholder="SUNB"
                    onChange={(e) => setSymbol(e.target.value.toUpperCase())} />
                </label>
              </div>
            </div>
            <p className="hint" style={{ marginTop: 8 }}>
              {image ? <button type="button" className="link" onClick={() => file.current?.click()}>Change image</button> : "Click the square or drop a file on it."} PNG, JPEG, GIF or WebP, up to 2 MB. Stored on our own servers.
            </p>

            <label className="lbl">Description <span className="count">{description.length}/600</span>
              <textarea className="input" rows={4} maxLength={600} value={description} placeholder="What is this coin about?" onChange={(e) => setDescription(e.target.value)} />
            </label>
            <div className="form-row">
              <label className="lbl">Website <span className="opt">optional</span>
                <input className="input" type="url" inputMode="url" maxLength={200} pattern="https://.+" title="A link starting with https://" value={website} placeholder="https://"
                  onChange={(e) => setWebsite(e.target.value)} />
              </label>
              <label className="lbl">X link <span className="opt">optional</span>
                <input className="input" type="url" inputMode="url" maxLength={200} pattern="https://(www\.)?(x|twitter)\.com/.+" title="A link on x.com" value={xUrl} placeholder="https://x.com/"
                  onChange={(e) => setXUrl(e.target.value)} />
              </label>
            </div>
            <p className="hint">The X link can be the coin's account, community or a post.</p>
          </fieldset>

          <div className="kv terms">
            <div><span className="k">Runs for</span><span className="v">{duration(minutes)}, from the moment it is listed</span></div>
            <div><span className="k">Target</span><span className="v num">{target}</span></div>
            <div><span className="k">Pool fee on buys</span><span className="v num">{((cfg?.launch.poolFeeBps ?? 50) / 100).toFixed(2)}%</span></div>
            <div><span className="k">You pay</span>
              <span className="v num">{!terms ? "A small refund bond + about 0.03 SOL network costs" : BigInt(terms.bondLamports) > 0n ? `${sol(terms.bondLamports, 3)} SOL refund bond + about 0.03 SOL network costs` : "About 0.03 SOL network costs"}</span>
            </div>
          </div>

          <button className="btn primary block lg" disabled={busy || !enabled}>{enabled || !cfg ? label : cfg.launch.reason === "demo" ? "Launching is off in the demo" : "Launching is not switched on yet"}</button>
          {wallet && <p className="fine">Connected: <Addr value={wallet} /></p>}
          {error && <div className="banner bad" style={{ margin: "14px 0 0" }}><Icon name="alert" /><div>{error}</div></div>}

          <div className="fine">
            <ul>
              <li>You get no allocation and no share of the raise. To hold the coin, buy into your own throw like anyone else.</li>
              <li>The refund bond makes sure buyers can be refunded in full if the target is missed. <Link to="/docs#launching">How it is used</Link></li>
              <li>Details cannot be edited once the throw is listed.</li>
            </ul>
          </div>
        </form>

        <div className="stack">
          <div className="card launch-card preview">
            <div className="eyebrow" style={{ marginBottom: 14 }}>Preview</div>
            <div className="top">
              <div className="who"><CoinMark symbol={ticker || "?"} image={image} /><div><div className="name">{name.trim() || "Your coin"}</div><div className="sym">{ticker || "TICKER"}</div></div></div>
              <span className="chip info"><Icon name="pulse" />Throw open</span>
            </div>
            <div className="big num">0.00<small>of {terms ? sol(terms.targetLamports) : recent ? sol(recent) : "…"} SOL</small></div>
            <Meter value={0} thin label="Raised so far" />
            <div className="foot"><span>0% · 0 buyers</span><span>{duration(minutes)} left</span></div>
            {description.trim() && <p className="about">{description.trim()}</p>}
          </div>

          <div className="card">
            <div className="card-head"><h3>What happens when you launch</h3></div>
            <div className="timeline">
              <div className={`tl ${state(0)}`}><div className="dot"><Icon name={state(0) === "done" ? "check" : "lock"} /></div>
                <div><div className="t">Your wallet creates the locked placeholder token</div><div className="d">Fixed supply, and nobody can ever mint more. Buyers get it as a receipt; it locks when it reaches them.</div></div></div>
              <div className={`tl ${state(1)}`}><div className="dot"><Icon name={state(1) === "done" ? "check" : "shield"} /></div>
                <div><div className="t">Your wallet creates the pool</div><div className="d">The whole supply goes in. The liquidity belongs to the platform's treasury wallet from the first second, never to you.</div></div></div>
              <div className={`tl ${state(2)}`}><div className="dot"><Icon name={state(2) === "done" ? "check" : "list"} /></div>
                <div><div className="t">It is checked on chain</div><div className="d">Supply, authorities, price range and ownership must match exactly, or the throw is not listed.</div></div></div>
              <div className={`tl ${state(3)}`}><div className="dot"><Icon name={state(3) === "done" ? "check" : "clock"} /></div>
                <div><div className="t">The throw opens for {duration(minutes)}</div><div className="d">Reaches the target: the coin launches on pump.fun with your name, image and links. Misses it: everyone is refunded.</div></div></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
