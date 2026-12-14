import { useEffect, useState } from "react";
import { Icon, Link, ThrowTile, useNow, usePoll, type ExplorePage, type ThrowGroup } from "./lib";

type Tab = "all" | ThrowGroup;
type Sort = "newest" | "ending" | "raised" | "buyers";

const TABS: { id: Tab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "open", label: "Open" },
  { id: "target", label: "Hit target" },
  { id: "refunded", label: "Refunded" },
  { id: "halted", label: "Halted" },
];

const SORTS: { id: Sort; label: string }[] = [
  { id: "newest", label: "Newest first" },
  { id: "ending", label: "Ending soonest" },
  { id: "raised", label: "Most raised" },
  { id: "buyers", label: "Most buyers" },
];

const PAGE = 24;
/** The most the list grows to; past this, searching is quicker than scrolling. */
const MOST = 240;

interface View { q: string; tab: Tab; sort: Sort }

/** The filters as the address bar holds them, so a filtered list can be linked to. */
function readView(): View {
  const p = new URLSearchParams(window.location.search);
  const tab = p.get("status"), sort = p.get("sort");
  return {
    q: (p.get("q") ?? "").slice(0, 64),
    tab: TABS.some((t) => t.id === tab) ? (tab as Tab) : "all",
    sort: SORTS.some((s) => s.id === sort) ? (sort as Sort) : "newest",
  };
}

function viewQuery(v: View): string {
  const p = new URLSearchParams();
  if (v.q.trim()) p.set("q", v.q.trim());
  if (v.tab !== "all") p.set("status", v.tab);
  if (v.sort !== "newest") p.set("sort", v.sort);
  return p.toString();
}

export function Explore() {
  const [view, setView] = useState<View>(readView);
  const [typed, setTyped] = useState(view.q);
  const [limit, setLimit] = useState(PAGE);
  const now = useNow(1000);

  // The search box filters a moment after typing stops, not on every key.
  useEffect(() => {
    if (typed.trim() === view.q.trim()) return;
    const t = setTimeout(() => { setView((v) => ({ ...v, q: typed })); setLimit(PAGE); }, 250);
    return () => clearTimeout(t);
  }, [typed, view.q]);

  // Keep the address bar in step with the filters, and follow it when a link or Back changes it.
  useEffect(() => {
    const qs = viewQuery(view);
    if (qs !== window.location.search.replace(/^\?/, "")) window.history.replaceState({}, "", qs ? `/explore?${qs}` : "/explore");
  }, [view]);
  useEffect(() => {
    const on = () => { const v = readView(); setView(v); setTyped(v.q); setLimit(PAGE); };
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);

  const qs = viewQuery(view);
  const { data, error, fresh } = usePoll<ExplorePage>(`/explore?${qs}${qs ? "&" : ""}limit=${limit}`, 8000);
  const items = data?.items ?? [];
  const set = (patch: Partial<View>) => { setView((v) => ({ ...v, ...patch })); setLimit(PAGE); };
  const clear = () => { setTyped(""); set({ q: "", tab: "all" }); };
  const searching = view.q.trim() !== "";
  const simulated = items.some((l) => l.cluster === "simulated");

  return (
    <div className="wrap">
      <div className="page-head explore-head">
        <div>
          <div className="eyebrow">Explore</div>
          <h1 style={{ marginTop: 10 }}>Every throw, open and finished</h1>
          <p className="muted" style={{ marginTop: 8, maxWidth: 620 }}>
            Each coin gets one hour to raise enough SOL to buy its whole pump.fun bonding curve. The ones that made it launched and were airdropped; the ones that did not were refunded in full.
          </p>
        </div>
        <Link className="btn primary" to="/launch"><Icon name="plus" />Launch a throw</Link>
      </div>

      <div className="toolbar">
        <label className="finder">
          <Icon name="search" />
          <input className="input" type="search" value={typed} maxLength={64} placeholder="Search by name, ticker or address"
            aria-label="Search throws" onChange={(e) => setTyped(e.target.value)} />
          {typed && <button type="button" className="icon-btn clear" aria-label="Clear search" onClick={() => { setTyped(""); set({ q: "" }); }}><Icon name="close" /></button>}
        </label>
        <label className="sort">
          <span>Sort</span>
          <select className="input" value={view.sort} onChange={(e) => set({ sort: e.target.value as Sort })}>
            {SORTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        </label>
      </div>

      <div className="explore-bar">
        <div className="tabs" role="tablist" aria-label="Filter throws">
          {TABS.filter((t) => t.id !== "halted" || view.tab === "halted" || (data?.counts.halted ?? 0) > 0).map((t) => (
            <button key={t.id} role="tab" aria-selected={view.tab === t.id} className={view.tab === t.id ? "on" : ""} onClick={() => set({ tab: t.id })}>
              {t.label}{data && <span className="n">{data.counts[t.id]}</span>}
            </button>
          ))}
        </div>
        <div className="result-line" aria-live="polite">
          {simulated && <span className="chip plain"><Icon name="info" />Simulated demo data</span>}
          {data && data.total > 0 && <span>{items.length < data.total ? `Showing ${items.length} of ${data.total}` : `${data.total} throw${data.total === 1 ? "" : "s"}`}</span>}
        </div>
      </div>

      {error && !data && <div className="banner bad"><Icon name="alert" /><div>Could not reach the status API: {error}</div></div>}

      {!data && !error && (
        <div className="grid cols-3" aria-hidden="true">
          {[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="card skeleton" />)}
        </div>
      )}

      {data && items.length === 0 && (
        <div className="card empty">
          {searching
            ? <>No throw matches “{view.q.trim()}”{view.tab !== "all" ? " under this filter" : ""}. <button type="button" className="link" onClick={clear}>Clear search</button></>
            : view.tab === "open" ? <>No throw is open right now. <Link to="/launch">Launch one</Link></>
            : view.tab === "all" ? <>No throws yet. <Link to="/launch">Launch the first one</Link></>
            : <>Nothing here yet. <button type="button" className="link" onClick={() => set({ tab: "all" })}>See all throws</button></>}
        </div>
      )}

      <div className={`grid cols-3 explore-grid${fresh ? "" : " stale"}`}>
        {items.map((l) => <ThrowTile key={l.id} l={l} now={now} about />)}
      </div>

      {data && items.length < data.total && (
        <div className="more">
          {limit < MOST
            ? <button type="button" className="btn ghost" disabled={!fresh} onClick={() => setLimit((n) => Math.min(n + PAGE, MOST))}>
                {fresh ? `Show more (${data.total - items.length} left)` : "Loading…"}
              </button>
            : <p className="muted">Showing the first {MOST}. Search or filter to find the rest.</p>}
        </div>
      )}
    </div>
  );
}
