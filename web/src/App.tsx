import { BRAND } from "./brand";
import { Docs } from "./Docs";
import { Explore } from "./Explore";
import { Home } from "./Home";
import { Launch } from "./Launch";
import { LaunchPage } from "./LaunchPage";
import { Addr, Link, usePath, usePoll, type SiteConfig } from "./lib";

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
  const isNew = /^\/launch\/?$/.test(path);
  const isExplore = /^\/explore\/?$/.test(path) || launch !== null;
  const token = usePoll<SiteConfig>("/config", 300_000).data?.platformToken ?? null;
  return (
    <>
      <header className="topbar">
        <div className="wrap">
          <Link to="/" className="brand"><img src="/mark.svg" alt="" />{BRAND.name}</Link>
          {token && <span className="topbar-token"><TokenChip token={token} /></span>}
          <nav className="nav" aria-label="Main">
            <Link to="/explore" className={isExplore ? "on" : ""}>Explore</Link>
            <Link to="/launch" className={isNew ? "on" : ""}>Launch</Link>
            <Link to="/docs" className={isDocs ? "on" : ""}><span className="wide">How it works</span><span className="narrow">Docs</span></Link>
          </nav>
        </div>
      </header>
      <main>
        {launch ? <LaunchPage id={decodeURIComponent(launch[1]!)} /> : isNew ? <Launch /> : isDocs ? <Docs /> : isExplore ? <Explore /> : <Home />}
      </main>
      <footer className="footer">
        <div className="wrap">
          <div className="footer-brand">
            <Link to="/" className="brand"><img src="/mark.svg" alt="" />{BRAND.name}</Link>
            <p>{BRAND.tagline}</p>
            {token && <p style={{ marginTop: 12 }}><TokenChip token={token} /></p>}
          </div>
          <nav className="footer-links" aria-label="Footer">
            <Link to="/explore">Explore throws</Link>
            <Link to="/launch">Launch a throw</Link>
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
