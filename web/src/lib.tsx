import { useEffect, useState, type MouseEvent, type ReactNode } from "react";

// ------------------------------------------------------------------ API types

export interface Launch {
  id: string; name: string; symbol: string; cluster: string; status: string; haltedReason: string | null; abortedReason: string | null; closedEarlyReason?: string | null;
  deadline: string; createdAt: string; targetLamports: string; selloutLamports: string; poolFeeBps: number;
  reserveLamports: string; description: string; website: string | null; xUrl: string | null; image: string | null; creator: string | null;
  raisedLamports: string; paidLamports: string; buyers: number; swaps: number; frozenAccounts: number;
  addresses: { placeholderMint: string | null; pool: string | null; treasury: string | null; freezer: string | null; realMint: string | null };
  realCoin: { mint: string; name: string | null; symbol: string | null; tokensBought: string | null } | null;
  withdrawnLamports: string | null; withdrawSignature: string | null; launchSignature: string | null; launchCostLamports: string | null;
  openFlags: { kind: string; count: number }[];
  reconciliation: { kind: string; ok: boolean; expected: string; actual: string; diff: string; at: string } | null;
  payouts: { id: number; kind: string; asset: string; status: string; manifestHash: string; total: string; items: number; confirmedItems: number; chunks: number }[];
}

export interface LedgerRow {
  wallet: string; paidLamports: string; soldLamports: string; netLamports: string; netTokens: string; buys: number; sells: number;
  accountState: string; flags: string[]; firstBuyAt: string | null;
  payouts: Record<string, { amount: string; status: string; signature: string | null }>;
}

export interface SwapRow { signature: string; eventIndex: number; slot: number; at: string | null; wallet: string; direction: string; solLamports: string; tokenAmount: string }
export interface TxRow { kind: string; status: string; signature: string; at: string }

/** One throw as the lists show it: enough for a card, nothing more. */
export interface ThrowCard {
  id: string; name: string; symbol: string; cluster: string; status: string; deadline: string; createdAt: string;
  targetLamports: string; raisedLamports: string; buyers: number; description: string; image: string | null; realMint: string | null;
}

export type ThrowGroup = "open" | "target" | "refunded" | "halted";

/** A page of throws from /api/explore, with how many match under each tab. */
export interface ExplorePage {
  total: number; counts: Record<"all" | ThrowGroup, number>; offset: number; limit: number; items: ThrowCard[];
}

/** Totals across every throw. */
export interface SiteStats { throws: number; bonded: number; buyers: number; raisedLamports: string; refundedLamports: string; simulated: boolean }

/** Public site settings from the server. */
export interface SiteConfig {
  cluster: string;
  platformToken: { mint: string; ticker: string | null } | null;
  launch: { enabled: boolean; reason: "demo" | "setup" | null; durationMinutes: number; poolFeeBps: number };
}

const BASE = import.meta.env.VITE_API_BASE ?? "";

/** A failed request. `code` is set when the server says exactly what went wrong, so the page need not read the wording. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const b = body as { error?: string; code?: string };
    throw new ApiError(b.error ?? `request failed (${res.status})`, res.status, b.code);
  }
  return body as T;
}

/** Fetches on mount and then on an interval; keeps the last good value while refreshing. */
export function usePoll<T>(path: string | null, ms = 6000): { data: T | null; error: string | null; fresh: boolean } {
  const [state, setState] = useState<{ data: T | null; from: string | null }>({ data: null, from: null });
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!path) return;
    let live = true;
    const load = () => api<T>(path).then((d) => { if (live) { setState({ data: d, from: path }); setError(null); } }).catch((e: Error) => { if (live) setError(e.message); });
    void load();
    const t = setInterval(load, ms);
    return () => { live = false; clearInterval(t); };
  }, [path, ms]);
  // `fresh` is false while the value on screen still belongs to the previous path.
  return { data: state.data, error, fresh: state.from === path };
}

// ------------------------------------------------------------------ formatting

export function sol(lamports: string | null | undefined, dp = 2): string {
  if (lamports === null || lamports === undefined) return "–";
  const neg = lamports.startsWith("-");
  const v = BigInt(neg ? lamports.slice(1) : lamports);
  const whole = v / 1_000_000_000n;
  const frac = (v % 1_000_000_000n).toString().padStart(9, "0").slice(0, dp);
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${dp ? "." + frac : ""}`;
}

/** Token base units (6 decimals) as a compact human number. */
export function tokens(units: string | null | undefined): string {
  if (!units) return "–";
  const n = Number(BigInt(units) / 1_000_000n);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return n.toLocaleString("en-US");
}

export const short = (a: string, n = 4) => (a.length <= n * 2 + 1 ? a : `${a.slice(0, n)}…${a.slice(-n)}`);
export const pct = (num: string, den: string) => (BigInt(den) === 0n ? 0 : Math.min(100, Number((BigInt(num) * 10_000n) / BigInt(den)) / 100));

export function when(iso: string | null): string {
  if (!iso) return "–";
  return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function countdown(iso: string, now: number): string {
  const ms = new Date(iso).getTime() - now;
  if (ms <= 0) return "ended";
  const d = Math.floor(ms / 86_400_000), h = Math.floor((ms % 86_400_000) / 3_600_000), m = Math.floor((ms % 3_600_000) / 60_000);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${Math.floor((ms % 60_000) / 1000)}s`;
}

export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export const explorer = {
  tx: (sig: string) => `https://solscan.io/tx/${sig}`,
  account: (a: string) => `https://solscan.io/account/${a}`,
};

// ------------------------------------------------------------------ status

export type Tone = "good" | "warn" | "bad" | "info" | "plain";

export const STATUS: Record<string, { label: string; tone: Tone; icon: IconName; blurb: string }> = {
  live: { label: "Throw open", tone: "info", icon: "pulse", blurb: "Buying is open. Tokens are locked until the outcome is known." },
  target_reached: { label: "Target reached", tone: "good", icon: "check", blurb: "The throw is full. The pump.fun launch is being prepared." },
  withdrawn: { label: "Launching", tone: "good", icon: "check", blurb: "Funds are in the treasury wallet and reconciled. The pump.fun launch is next." },
  launched: { label: "Bonded", tone: "good", icon: "check", blurb: "The real coin is live and the whole curve was bought. The airdrop is being prepared." },
  airdropping: { label: "Airdrop in progress", tone: "good", icon: "send", blurb: "The real coin is being sent to buyers." },
  complete: { label: "Bonded and airdropped", tone: "good", icon: "check", blurb: "The real coin launched and every buyer received their share." },
  expired: { label: "Deadline passed", tone: "warn", icon: "clock", blurb: "The target was not reached. Refunds are being prepared." },
  refunding: { label: "Refunds in progress", tone: "warn", icon: "undo", blurb: "Every buyer is being sent back exactly the SOL they paid." },
  refunded: { label: "Fully refunded", tone: "plain", icon: "undo", blurb: "The target was not reached. Every buyer got back exactly the SOL they paid." },
  halted: { label: "Halted", tone: "bad", icon: "alert", blurb: "A safety check stopped this launch. No funds move until it is resolved." },
  draft: { label: "Draft", tone: "plain", icon: "clock", blurb: "Not open yet." },
};

// ------------------------------------------------------------------ icons

export type IconName = "check" | "clock" | "undo" | "alert" | "pulse" | "send" | "copy" | "ext" | "lock" | "info" | "shield" | "list" | "arrow" | "image" | "globe" | "plus" | "search" | "close";

const PATHS: Record<IconName, ReactNode> = {
  check: <path d="M3.5 8.5l3 3 6-7" />,
  clock: <><circle cx="8" cy="8" r="5.75" /><path d="M8 5v3.2l2 1.3" /></>,
  undo: <path d="M5.5 3.5L2.75 6.25 5.5 9M3 6.25h6a3.5 3.5 0 010 7H6.5" />,
  alert: <><path d="M8 2.5l6 10.5H2L8 2.5z" /><path d="M8 6.75v3M8 11.6v.1" /></>,
  pulse: <path d="M1.5 8h3l1.5-4 3 8 1.5-4h4" />,
  send: <path d="M14 2L7.25 8.75M14 2l-4.25 12-2.5-5.25L2 6.25 14 2z" />,
  copy: <><rect x="5.5" y="5.5" width="8" height="8" rx="2" /><path d="M10.5 5.5V4a1.5 1.5 0 00-1.5-1.5H4A1.5 1.5 0 002.5 4v5A1.5 1.5 0 004 10.5h1.5" /></>,
  ext: <path d="M6.5 3.5h-3v9h9v-3M9.5 2.5h4v4M13.5 2.5l-6 6" />,
  lock: <><rect x="3.25" y="7" width="9.5" height="6.5" rx="1.75" /><path d="M5.5 7V5.25a2.5 2.5 0 015 0V7" /></>,
  info: <><circle cx="8" cy="8" r="5.75" /><path d="M8 7.25v3.5M8 5.1v.1" /></>,
  list: <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.1M2.5 8h.1M2.5 12h.1" />,
  arrow: <path d="M3 8h10M9 4l4 4-4 4" />,
  image: <><rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2.25" /><circle cx="5.9" cy="6.3" r="1.1" /><path d="M2.75 11.25l3.1-3 2.4 2.2 2-1.9 3 2.8" /></>,
  globe: <><circle cx="8" cy="8" r="5.75" /><path d="M2.25 8h11.5M8 2.25c1.8 1.6 2.6 3.5 2.6 5.75S9.8 12.15 8 13.75C6.2 12.15 5.4 10.25 5.4 8S6.2 3.85 8 2.25z" /></>,
  plus: <path d="M8 3.25v9.5M3.25 8h9.5" />,
  search: <><circle cx="7.1" cy="7.1" r="4.35" /><path d="M10.4 10.4l3.1 3.1" /></>,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  shield: <><path d="M8 2l5 1.75v4c0 3-2.1 5.2-5 6.25-2.9-1.05-5-3.25-5-6.25v-4L8 2z" /><path d="M5.75 8l1.6 1.6 3-3.2" /></>,
};

export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}

/** A coin's picture, or its first two letters when it has none. `image` is an API path or a local preview. */
export function CoinMark({ symbol, image, size }: { symbol: string; image?: string | null; size?: "lg" }) {
  const cls = `monogram${size ? " " + size : ""}`;
  if (!image) return <span className={cls} aria-hidden="true">{symbol.slice(0, 2)}</span>;
  return <img className={cls} src={image.startsWith("/api/") ? `${BASE}${image}` : image} alt="" />;
}

export function Chip({ status }: { status: string }) {
  const s = STATUS[status] ?? { label: status, tone: "plain" as Tone, icon: "info" as IconName };
  return <span className={`chip ${s.tone}`}><Icon name={s.icon} />{s.label}</span>;
}

export function Meter({ value, thin, label }: { value: number; thin?: boolean; label: string }) {
  return (
    <div className={`meter${thin ? " thin" : ""}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)} aria-label={label}>
      <span style={{ width: `${value}%` }} />
    </div>
  );
}

/** One throw in a grid: what it has raised, how far along it is and how it stands. */
export function ThrowTile({ l, now, about }: { l: ThrowCard; now: number; about?: boolean }) {
  const open = l.status === "live";
  const p = pct(l.raisedLamports, l.targetLamports);
  return (
    <Link to={`/launch/${l.id}`} className="card launch-card">
      <div className="top">
        <div className="who"><CoinMark symbol={l.symbol} image={l.image} /><div><div className="name">{l.name}</div><div className="sym">{l.symbol}</div></div></div>
        <Chip status={l.status} />
      </div>
      {about && l.description && <p className="blurb">{l.description}</p>}
      <div className="big num">{sol(l.raisedLamports)}<small>of {sol(l.targetLamports)} SOL</small></div>
      <Meter value={p} thin label={`${l.name} raised`} />
      <div className="foot">
        <span>{p.toFixed(0)}% · {l.buyers} buyer{l.buyers === 1 ? "" : "s"}</span>
        <span>{open ? `${countdown(l.deadline, now)} left` : `Opened ${when(l.createdAt)}`}</span>
      </div>
    </Link>
  );
}

export function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button className="icon-btn" title={done ? "Copied" : "Copy"} aria-label="Copy to clipboard"
      onClick={() => { void navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); }); }}>
      <Icon name={done ? "check" : "copy"} />
    </button>
  );
}

/** An address or signature: shortened, copyable, and linked to the explorer unless the data is simulated. */
export function Addr({ value, kind = "account", linked = true, n = 4 }: { value: string | null; kind?: "account" | "tx"; linked?: boolean; n?: number }) {
  if (!value) return <span className="muted">–</span>;
  return (
    <span className="addr">
      {linked
        ? <a href={kind === "tx" ? explorer.tx(value) : explorer.account(value)} target="_blank" rel="noreferrer" title={value}>{short(value, n)}</a>
        : <span className="txt" title={value}>{short(value, n)}</span>}
      <Copy text={value} />
    </span>
  );
}

// ------------------------------------------------------------------ tiny router

export function usePath(): string {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const on = () => setPath(window.location.pathname);
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);
  return path;
}

export function navigate(to: string): void {
  window.history.pushState({}, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
  if (!to.includes("#")) window.scrollTo(0, 0);
}

export function Link({ to, className, children }: { to: string; className?: string; children: ReactNode }) {
  const onClick = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).blur();
    navigate(to);
  };
  return <a href={to} className={className} onClick={onClick}>{children}</a>;
}
