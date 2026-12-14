import { BRAND } from "./brand";
import { Docs } from "./Docs";
import { Home } from "./Home";
import { LaunchPage } from "./LaunchPage";
import { Addr, Link, usePath, usePoll } from "./lib";

interface SiteConfig { cluster: string; platformToken: { mint: string; ticker: string | null } | null }

/** The platform token's contract address, when one is configured on the server. */
function TokenChip({ token }: { token: NonNullable<SiteConfig["platformToken"]> }) {
  return (
    <span className="token-chip" title="Platform token contract address">
      <b>{token.ticker ? `$${token.ticker}` : "Token"}</b>
      <Addr value={token.mint} />
    </span>
  );
}

export function App() {
  const path = usePath();
  const launch = /^\/launch\/([^/]+)\/?$/.exec(path);
  const isDocs = path.startsWith("/docs");
  const token = usePoll<SiteConfig>("/config", 300_000).data?.platformToken ?? null;
  return (
    <>
      <header className="topbar">
        <div className="wrap">
          <Link to="/" className="brand"><img src="/mark.svg" alt="" />{BRAND.name}</Link>
          {token && <span className="topbar-token"><TokenChip token={token} /></span>}
          <nav className="nav" aria-label="Main">
            <Link to="/" className={!isDocs ? "on" : ""}>Throws</Link>
            <Link to="/docs" className={isDocs ? "on" : ""}>How it works</Link>
          </nav>
        </div>
      </header>
      <main>
        {launch ? <LaunchPage id={decodeURIComponent(launch[1]!)} /> : isDocs ? <Docs /> : <Home />}
      </main>
      <footer className="footer">
        <div className="wrap">
          <div className="footer-brand">
            <Link to="/" className="brand"><img src="/mark.svg" alt="" />{BRAND.name}</Link>
            <p>{BRAND.tagline}</p>
            {token && <p style={{ marginTop: 12 }}><TokenChip token={token} /></p>}
          </div>
          <nav className="footer-links" aria-label="Footer">
            <Link to="/">Throws</Link>
            <Link to="/docs">How it works</Link>
            <Link to="/docs#custody">Who holds the money</Link>
            <Link to="/docs#verify">Verify it yourself</Link>
            <Link to="/docs#risks">Risks</Link>
          </nav>
          <p className="footer-note">No custom contract: SPL Token, Meteora, pump.fun and Squads. Nothing here is financial advice.</p>
        </div>
      </footer>
    </>
  );
}
