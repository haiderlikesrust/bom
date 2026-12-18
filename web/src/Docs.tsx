import { useEffect } from "react";
import { BRAND } from "./brand";
import { Icon, Link } from "./lib";

const SECTIONS: [string, string][] = [
  ["overview", "The short version"],
  ["steps", "A throw, step by step"],
  ["buying", "Buying in"],
  ["locked", "Why your tokens are locked"],
  ["bonded", "If the target is reached"],
  ["refund", "If the target is missed"],
  ["launching", "Launching a throw"],
  ["fees", "Fees and costs"],
  ["custody", "Who holds the money"],
  ["safety", "Safety checks"],
  ["verify", "Verify it yourself"],
  ["risks", "Risks"],
  ["faq", "Questions"],
];

export function Docs() {
  // Deep links such as /docs#fees: scroll once the page has rendered.
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (id) document.getElementById(id)?.scrollIntoView();
  }, []);

  return (
    <div className="wrap docs">
      <nav className="toc" aria-label="On this page">
        <div className="eyebrow">On this page</div>
        {SECTIONS.map(([id, label]) => <a key={id} href={`#${id}`}>{label}</a>)}
      </nav>

      <article className="prose">
        <div className="eyebrow">How {BRAND.name} works</div>
        <h1 style={{ marginTop: 12 }}>A launch that bonds, or comes right back.</h1>
        <p className="lede">
          {BRAND.name} runs token launches as <strong>throws</strong>, with one promise: either the throw raises enough to buy the entire pump.fun bonding curve
          and you receive the real coin, or you are refunded exactly the SOL you paid. This page explains how that works, who holds
          the money, what it costs, and what can go wrong.
        </p>

        <section id="overview">
          <h2>The short version</h2>
          <ul>
            <li>A <strong>throw</strong> is one launch round: a pool that collects SOL toward a fixed target, with one hour on the clock. It is not an ordinary presale. The SOL is held for one of two outcomes only: buying the real coin's whole curve, or going back to the buyers.</li>
            <li>You buy a <strong>placeholder token</strong> from a Meteora pool. It is a receipt, not the real coin.</li>
            <li>The placeholder is <strong>locked</strong> in your wallet seconds after you receive it. Nobody can sell or move it.</li>
            <li>Every launch has a <strong>target</strong> (the cost of the whole pump.fun curve, about 86 SOL today) and a <strong>deadline one hour after it opens</strong>.</li>
            <li><strong>Target reached:</strong> the real coin is created on pump.fun, the whole curve is bought in the same transaction, and the coins are airdropped to buyers in proportion to their placeholder tokens.</li>
            <li><strong>Target missed:</strong> every wallet is sent back exactly the SOL it paid, pool fee included.</li>
            <li>The money is in the pool while a throw is open, then in the platform's <strong>treasury wallet</strong>. Its address is on every launch page.</li>
          </ul>
          <div className="callout good">
            <Icon name="shield" />
            <div>
              <p><strong>There is no custom smart contract.</strong> {BRAND.name} only uses programs that already run on Solana: SPL Token, Meteora DAMM v2 and pump.fun. Everything it does is an ordinary transaction you can inspect.</p>
            </div>
          </div>
          <div className="callout warn">
            <Icon name="alert" />
            <div>
              <p><strong>That also means the refund is not enforced by code.</strong> It is carried out by the platform, from a wallet it controls, following a public ledger. Read <a href="#custody">who holds the money</a> and <a href="#risks">the risks</a> before you buy.</p>
            </div>
          </div>
        </section>

        <section id="steps">
          <h2>A throw, step by step</h2>
          <div className="card soft steps stack">
            <div className="step"><h4>The throw opens</h4><p>Anyone can <a href="#launching">open one</a>. A placeholder token is minted with a fixed supply and placed, on its own, in a Meteora pool. The pool's liquidity position belongs to the platform's treasury wallet. The launch page shows the target, the deadline and every address.</p></div>
            <div className="step"><h4>People buy</h4><p>Each buy sends SOL into the pool and placeholder tokens to the buyer. A watcher records the wallet, the SOL paid, the tokens received and the transaction signature, then locks the buyer's token account.</p></div>
            <div className="step"><h4>The throw ends</h4><p>It ends as soon as the target is reached, or one hour after it opened, whichever comes first.</p></div>
            <div className="step"><h4>The treasury withdraws</h4><p>The platform withdraws all SOL from the pool into its treasury wallet. The amount withdrawn is checked against the buyer ledger. If the two do not match, everything stops.</p></div>
            <div className="step"><h4>Airdrop or refund</h4><p>Reached: the treasury creates the real coin, buys the whole curve and airdrops it. Missed: the treasury refunds every buyer. Every payout transaction is linked on the launch page.</p></div>
          </div>
        </section>

        <section id="buying">
          <h2>Buying in</h2>
          <h3>What you need</h3>
          <ul>
            <li>A Solana wallet <strong>you control</strong> (Phantom, Solflare, Backpack). Refunds and airdrops go to the wallet that bought. Do not buy from an exchange account or any address you cannot receive SOL and tokens on.</li>
            <li>The SOL you want to put in, plus a little for the network fee and about 0.002 SOL of rent for the token account that holds your placeholder. Every buy uses a new token account, because the one from your last buy is locked, so buying twice costs that rent twice. You get it back when you close the accounts after the throw.</li>
          </ul>
          <h3>Price</h3>
          <p>
            The pool is shaped to follow pump.fun's own bonding curve. Early buyers get more placeholder tokens per SOL than later
            buyers, in the same proportion as if they had bought the real curve at that point. Your share of the airdrop is your share
            of all placeholder tokens sold.
          </p>
          <h3>Slippage, and why it matters here</h3>
          <p>
            The buy button on this site builds a transaction with a tight limit: if the price moves more than 0.5% against you before
            your buy lands, the buy fails and you keep your SOL. Keep it that way. A buy with loose or unlimited slippage can be
            sandwiched by a bot, and that is the one way a buyer can receive fewer tokens than the price implied.
          </p>
          <h3>When the pool is almost full</h3>
          <p>If your buy is larger than what is left, only the part that fits is spent. The rest of your SOL never leaves your wallet.</p>
          <h3>Buying somewhere else</h3>
          <p>
            The pool is a normal Meteora pool, so it can be reached directly or through an aggregator. Those buys are recorded the
            same way, against the wallet that owns the token account receiving the placeholder. If a route makes the buyer unclear,
            the buy is flagged on the launch page. A buy is paid to the wallet that owns the token account the placeholder went
            into, and only for the placeholder that wallet still holds when the throw ends. If a route passes your tokens
            through an account that is not yours, the ledger cannot tell the buy was yours: buy from this site, or directly
            with your own wallet.
          </p>
        </section>

        <section id="locked">
          <h2>Why your tokens are locked</h2>
          <p>
            If placeholder tokens could be sold back to the pool, "you get back what you paid" would stop being true: sellers would
            take SOL out, and the pool would no longer hold what the ledger says it should. So each buyer's token account is frozen
            using SPL Token's standard freeze authority, normally within a few seconds of the buy.
          </p>
          <ul>
            <li>Locked tokens cannot be sold, transferred or burned. This is expected. Your wallet may show them as frozen.</li>
            <li>The placeholder's name says what it is: <code>LOCKED THROW</code>, with the deadline and addresses in its metadata.</li>
            <li>Your claim is tied to <strong>the wallet that bought</strong>, as recorded in the ledger, and to the placeholder that wallet still holds when the pool is emptied. Holding placeholder you did not buy from the pool earns nothing, and neither does placeholder you bought and no longer hold: if you manage to move it out before the lock lands, you are paid only for what stayed.</li>
            <li>After the pool has been emptied the accounts are unlocked. The placeholder is worthless by then; you can burn it and close the account to get the rent back.</li>
          </ul>
          <p>
            A sell that slips through before the lock is recorded too. That wallet's entry becomes what it paid minus what it took
            out, it is flagged publicly, and it is refunded or airdropped only on the remainder.
          </p>
        </section>

        <section id="bonded">
          <h2>If the target is reached</h2>
          <ol>
            <li>The treasury wallet withdraws the SOL from the pool and the amount is reconciled against the ledger.</li>
            <li>The treasury creates the real coin on pump.fun and buys the entire bonding curve in a <strong>single transaction</strong>. The treasury is both the creator and the buyer, so there is no gap for anyone to get in first. If the price is not exactly as expected, the transaction fails and nothing is spent.</li>
            <li>With the curve complete, the coin graduates to PumpSwap under pump.fun's normal rules.</li>
            <li>The coins bought are airdropped to buyers, pro rata to the placeholder tokens each wallet bought and still holds. Rounding is settled to the last unit, so the amounts add up exactly to what the treasury bought.</li>
            <li>Sending the coin opens a coin account for each wallet, about 0.002 SOL each, paid from this throw's own money: what it raised and its bond, less what the curve cost. With the standard settings that covers roughly 300 wallets. If a throw has more buyers than it can pay accounts for, the largest shares are sent and the smallest are held in the treasury, each recorded against its wallet on the launch page, until the operator sends them by hand.</li>
            <li>Any SOL left over from the raise, after the launch and the airdrop transactions are paid for, is returned to buyers pro rata to SOL paid. A share under 0.001 SOL is not sent, and nothing is sent if less than 0.02 SOL is left in total.</li>
          </ol>
          <p>
            These steps run by themselves. A settlement service run by the platform takes each one as soon as the step before it
            is confirmed, and nobody has to start it.
          </p>
          <p>
            At today's pump.fun settings the curve holds 793.1 million of the coin's 1 billion supply, so buyers end up with
            about 79% between them. The remaining coins and the SOL collected by the curve become the coin's trading liquidity. Those
            numbers are pump.fun's, and they are read from chain when a launch is created.
          </p>
          <div className="callout warn">
            <Icon name="alert" />
            <div><p>From this point the coin is an ordinary memecoin. Everyone receives their airdrop at about the same time and can sell. Its price can fall to nothing. {BRAND.name}'s promise covers the throw, not what the coin does afterwards.</p></div>
          </div>
          <h3>If the launch cannot be completed</h3>
          <p>
            If the target was reached but the pump.fun purchase cannot go through, for example because pump.fun changed its pricing
            and the curve now costs more than was raised, or because pump.fun keeps rejecting the launch transaction, the launch
            is switched to the refund path automatically and every buyer is refunded as described below. The reason is shown on
            the launch page.
          </p>
        </section>

        <section id="refund">
          <h2>If the target is missed</h2>
          <ol>
            <li>About 20 seconds after the deadline, once every buy made before it has been read from the chain, the launch is marked expired. Buying through this site closes at the deadline.</li>
            <li>The treasury wallet withdraws all SOL from the pool.</li>
            <li>The withdrawal is reconciled against the ledger, and the SOL withdrawn plus the throw's reserve must cover every refund in full. Otherwise it halts.</li>
            <li>A refund list is built from the ledger: each wallet, and exactly the SOL it paid. The list is fingerprinted, and only that exact list is paid. A refund under 0.0009 SOL is not sent, because the network cannot always deliver an amount that small; it is recorded on the launch page instead.</li>
            <li>Refunds are sent in batches. Each batch can execute only once, so a crash or a retry can never pay anyone twice or skip anyone.</li>
          </ol>
          <p>
            <strong>You do not need to claim anything.</strong> The SOL arrives in the wallet that bought. The launch page shows your
            refund amount and links the transaction that paid it.
          </p>
          <h3>How long it takes</h3>
          <p>
            There is no on-chain timer. The platform's settlement service starts the withdrawal and the refunds by itself once the
            deadline passes, so they follow shortly after the deadline rather than in the same second. If that service is down,
            payouts wait until it is back. The launch page shows which step a launch is on and how many wallets have been paid.
          </p>
          <h3>What "exactly what you paid" covers</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Item</th><th>Refunded?</th></tr></thead>
              <tbody>
                <tr><td>SOL you sent into the pool, including the pool's trading fee</td><td><strong>Yes, in full</strong></td></tr>
                <tr><td>Solana network fee for your buy (a fraction of a cent)</td><td>No</td></tr>
                <tr><td>Rent for your placeholder token account (about 0.002 SOL)</td><td>Recoverable by you: close the account after it is unlocked</td></tr>
              </tbody>
            </table>
          </div>
        </section>

        <section id="launching">
          <h2>Launching a throw</h2>
          <p>
            Anyone can open a throw from the <Link to="/launch">launch page</Link>. You give the coin a name, a ticker, an image and a
            description, and optionally a website and an X link. Every throw runs for <strong>one hour</strong> from the moment it is listed.
          </p>
          <h3>What your wallet signs</h3>
          <ol>
            <li><strong>The placeholder token.</strong> Fixed supply, with minting switched off for good in the same transaction. The authority that locks buyers' accounts is the platform's, and so is the token's metadata.</li>
            <li><strong>The pool.</strong> The whole supply goes into a Meteora pool, and the pool's liquidity position is created in the name of the platform's treasury wallet. From the first second, only that wallet can withdraw what buyers pay in, never you. The same transaction posts your refund bond.</li>
          </ol>
          <p>
            Your wallet asks you to approve both before either is sent, and they are then sent one right after the other.
            The pool's address is fixed by the token, and on Meteora anyone can create a pool at it once the token exists,
            so the token is left without its pool for about a second rather than for as long as a second approval takes.
            You pay the network costs for both (about 0.03 SOL) and the bond. {BRAND.name} never asks for your keys: it builds the two
            transactions, your wallet signs them, and it refuses to send anything that is not exactly what it built.
          </p>
          <h3>Checked before it is listed</h3>
          <p>
            A throw only appears on this site after it has been read back from the chain and matches in every respect that
            protects buyers: the supply, that no more can be minted, who can lock accounts, the pool's price range, that the whole
            supply is in the pool, and that the platform's treasury wallet owns all of the pool's liquidity. If anything differs, it is not listed.
          </p>
          <h3>The refund bond</h3>
          <p>
            Meteora keeps a fifth of every pool fee, and that part never comes back out of the pool. So that buyers can still be
            refunded every SOL if the target is missed, the creator posts a small bond (about 0.11 SOL at today's prices), sized for a
            throw that sells out completely. It sits in the treasury wallet and is counted in the <a href="#safety">refund check</a>.
            What is left of it after refunds, or all of it if the throw bonds, stays with the platform; it is not returned automatically.
          </p>
          <h3>What the creator gets</h3>
          <p>
            No allocation and no share of the raise. If the throw bonds, the entire raise buys the curve and every coin goes to the
            buyers in proportion to what they put in. A creator who wants to hold the coin buys into the throw like anyone else. The
            real coin launches with the name, ticker, image, description and links given here; they cannot be edited after listing.
          </p>
          <div className="callout warn">
            <Icon name="alert" />
            <div>
              <p><strong>A listing is not an endorsement.</strong> Names, images, descriptions and links are written by the creator and are not checked by anyone. The on-chain checks protect your SOL; they say nothing about whether a coin is worth buying.</p>
            </div>
          </div>
          <h3>After the hour</h3>
          <p>
            Buying closes when the target is reached or the hour is up. What comes next, withdrawing to the treasury and then the
            launch or the refunds, is done automatically by the platform's settlement service, so it follows shortly after rather
            than in the same second.
          </p>
        </section>

        <section id="fees">
          <h2>Fees and costs</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Cost</th><th>How much</th><th>Who pays, and when</th></tr></thead>
              <tbody>
                <tr><td>Pool fee</td><td>Shown on each launch page (0.5% by default)</td><td>Part of every buy. Most of it stays with the pool and comes out with the raise; Meteora keeps a fifth of the fee as its protocol share.</td></tr>
                <tr><td>pump.fun fee</td><td>About 1.25% of the curve purchase</td><td>Paid from the raise, only if the launch bonds. It is already included in the target.</td></tr>
                <tr><td>Launch transaction costs</td><td>Around 0.1 SOL</td><td>Account rent and network fees, paid from the raise if the launch bonds. Included in the target.</td></tr>
                <tr><td>Airdrop transaction costs</td><td>About 0.002 SOL per buyer</td><td>Rent for each buyer's coin account, plus network fees. Taken from what is left of the raise after the launch, so it reduces the leftover SOL returned to buyers, never the coins.</td></tr>
                <tr><td>Refund transaction costs</td><td>Small</td><td>Paid by the operator, not deducted from refunds.</td></tr>
                <tr><td>Opening a throw</td><td>About 0.03 SOL, plus the refund bond</td><td>Paid by the creator when the throw is created. See <a href="#launching">launching a throw</a>.</td></tr>
              </tbody>
            </table>
          </div>
          <h3>The reserve</h3>
          <p>
            Meteora's protocol share of the pool fee never comes back out of the pool. To refund buyers in full anyway, a reserve
            sits in the treasury before the throw opens: the creator's <a href="#launching">refund bond</a>, or SOL put in by the
            operator. On the refund path, the reserve covers that share and any rounding dust, so every buyer still gets back
            exactly what they paid.
          </p>
          <h3>Why the target is what it is</h3>
          <p>
            The target is pump.fun's live price for the whole curve, plus its fee, plus launch costs and a small margin, fixed when
            the launch is created. The pool holds slightly more placeholder than the target needs, so reaching the target never
            depends on somebody buying the very last fraction.
          </p>
        </section>

        <section id="custody">
          <h2>Who holds the money</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Stage</th><th>Where the SOL is</th><th>Who can move it</th></tr></thead>
              <tbody>
                <tr><td>While the throw is open</td><td>Inside the Meteora pool</td><td>Only the owner of the pool's liquidity position, which is the platform's treasury wallet</td></tr>
                <tr><td>After withdrawal</td><td>In the treasury wallet</td><td>Whoever holds that wallet's key, which is the platform</td></tr>
                <tr><td>Payout</td><td>Sent from the treasury to buyers</td><td>The platform's software, paying the fingerprinted list batch by batch</td></tr>
              </tbody>
            </table>
          </div>
          <h3>The keys, and what each can do</h3>
          <ul>
            <li><strong>Treasury wallet.</strong> An ordinary wallet with a single key, held by the platform. It owns every pool's liquidity, makes the withdrawal, buys the pump.fun curve and sends every refund and airdrop. Its address is linked on every launch page, so everything it does is public.</li>
            <li><strong>Lock authority.</strong> A separate key that can only freeze and unfreeze placeholder token accounts. It is kept apart so locking is fast. It cannot move SOL or tokens.</li>
            <li><strong>Mint authority.</strong> Removed when the placeholder is created. Nobody can mint more.</li>
          </ul>
          <div className="callout warn">
            <Icon name="alert" />
            <div>
              <p><strong>What you are trusting.</strong> The platform. One key controls the treasury wallet, and there is no multisig and no second approval. That key sits on the platform's server, where software sends withdrawals, launches and payouts without a person checking each one. If that key were stolen, lost or misused, the SOL from every open and unsettled throw could be taken or stuck. No program on chain forces the treasury to refund you. What you get instead is that every step is public: the wallet, the ledger and every payout can be checked by anyone.</p>
            </div>
          </div>
        </section>

        <section id="safety">
          <h2>Safety checks</h2>
          <h3>Reconciliation before any payout</h3>
          <p>
            Before a single payout is built, the SOL actually withdrawn from the pool must equal what the ledger says it should be:
            everything buyers paid, minus anything sold back, minus Meteora's protocol share. The allowed difference is a few
            lamports of rounding per trade. Anything more and the launch is <strong>halted</strong>: no payout can be built, proposed
            or executed until the difference is explained. The result is shown on the launch page.
          </p>
          <h3>Payouts that cannot double-pay</h3>
          <ul>
            <li>The payout list is fixed and fingerprinted. Only that exact list is paid; a changed list is refused.</li>
            <li>Each batch is one transaction, and its signature is written down before it is sent. A batch is only ever sent again once the earlier transaction is proven to have failed or expired. This rule is kept by our software; nothing on chain enforces it.</li>
            <li>Before sending anything, the software checks chain state, so after a crash it resumes from the first unpaid batch.</li>
            <li>Every payout transaction signature is logged and shown next to the wallet it paid.</li>
          </ul>
          <h3>Flags</h3>
          <p>
            Anything unusual is flagged publicly: a sell that got in before the lock, a buy whose buyer is unclear, a token balance
            that does not match the ledger. Flags are reviewed before payout and stay visible afterwards.
          </p>
        </section>

        <section id="verify">
          <h2>Verify it yourself</h2>
          <p>Every address on a launch page links to a block explorer. You do not have to take this site's word for anything:</p>
          <ul>
            <li><strong>Placeholder token.</strong> Fixed supply, mint authority removed, freeze authority set to the lock authority shown on the page.</li>
            <li><strong>Pool.</strong> A Meteora DAMM v2 pool holding the placeholder against SOL. Its liquidity position is owned by the treasury wallet.</li>
            <li><strong>Treasury wallet.</strong> Open it in an explorer to see its balance and every transaction it has ever sent.</li>
            <li><strong>Your buy.</strong> Find your wallet in the buyer ledger. SOL paid should match your transaction exactly.</li>
            <li><strong>Your payout.</strong> The ledger links the transaction that refunded or airdropped to your wallet.</li>
            <li><strong>The totals.</strong> SOL withdrawn, the reconciliation result, and the pump.fun launch transaction are all linked.</li>
          </ul>
        </section>

        <section id="risks">
          <h2>Risks</h2>
          <p>Read these before buying. Only put in what you can afford to lose.</p>
          <h3>One key holds the funds</h3>
          <p>Refunds and airdrops are sent by the platform from a single treasury wallet. It is a hot wallet: its key is kept on the platform's server, where an automatic service uses it to withdraw, launch and pay out, and there is no multisig. Nobody reviews those transactions before they are sent; the checks are the ones described on this page. If that key is stolen, lost or misused, funds from every unsettled throw could be taken, delayed or stuck. This is the main trust assumption.</p>
          <h3>The lock is fast, not instant</h3>
          <p>
            Without a custom program a buy and the lock cannot happen in one step. A bot can buy and sell inside a single
            transaction, before any lock is possible. Such trades pay fees and are netted out in the ledger, but a bot can profit by
            sandwiching a buyer who allowed high slippage, and that profit comes out of the pool. The reserve is there to
            absorb it. If losses ever exceeded the reserve, payouts halt until the gap is covered, which could delay refunds or, if
            the operator did not cover it, reduce them.
          </p>
          <h3>The pool is open to anyone</h3>
          <p>
            A throw's pool is an ordinary Meteora pool, and Meteora lets any wallet add its own liquidity to one. Someone who
            does takes a share of every buy made while they are in the pool, and that share never reaches the treasury. The
            watcher checks for this every few seconds. When it sees it, the throw is closed at once: buying on this site stops,
            the treasury withdraws straight away, and every buyer is refunded in full if what was withdrawn plus the bond
            covers it. If it does not, the throw is halted with the SOL in the treasury. It cannot be prevented, only caught
            quickly, so buys made in the seconds before it is caught can leave refunds short, and anyone can end a throw early
            this way.
          </p>
          <h3>Anyone can open a throw</h3>
          <p>Throws are opened by their creators, not vetted by {BRAND.name}. A coin's name, image and links can imitate something else. The refund protects what you paid if the target is missed; it does not make the coin a good one.</p>
          <h3>pump.fun can change</h3>
          <p>The target is based on pump.fun's settings when the launch was created. If they change so that the raise no longer covers the curve, the launch is aborted and refunded rather than completed.</p>
          <h3>Third-party programs</h3>
          <p>{BRAND.name} depends on Meteora, pump.fun and Solana itself. A bug, an outage or a rule change in any of them could delay a launch or a refund, or in the worst case lose funds.</p>
          <h3>Software</h3>
          <p>The watcher, ledger and payout tools run off chain. They are tested, including crashes in the middle of payouts, but they have not had an independent audit. The halts and public ledger exist so a software mistake stops the process instead of paying out wrongly.</p>
          <h3>The coin itself</h3>
          <p>A successful launch gives you a memecoin with no promise of value. Many buyers receive it at once. Nothing here is financial advice.</p>
          <h3>Wallets that cannot receive</h3>
          <p>If you buy from an address that cannot receive SOL or tokens, such as an exchange deposit address, your refund or airdrop may be unrecoverable.</p>
        </section>

        <section id="faq">
          <h2>Questions</h2>
          <details><summary>Do I have to do anything to get my refund or airdrop?</summary><p>No. It is sent to the wallet that bought. There is nothing to claim and nothing to sign. Anyone asking you to connect a wallet to "claim" is not us.</p></details>
          <details><summary>Why can't I sell or move my placeholder tokens?</summary><p>They are locked on purpose, so the pool always holds what buyers paid. See <a href="#locked">why your tokens are locked</a>.</p></details>
          <details><summary>Can I buy more than once?</summary><p>Yes. All buys from the same wallet are added together in the ledger.</p></details>
          <details><summary>Can I get out before the hour is up?</summary><p>No. Once you buy, you are in until the launch bonds or the hour passes. That is what makes the refund exact for everyone.</p></details>
          <details><summary>What happens to my placeholder tokens afterwards?</summary><p>They have no value once the pool is emptied. Accounts are unlocked automatically once the throw is fully paid out. You can then burn them and close the account to recover its rent.</p></details>
          <details><summary>What if a throw reaches the target before the deadline?</summary><p>It ends early and moves straight to withdrawal and launch.</p></details>
          <details><summary>What does "Halted" mean on a launch page?</summary><p>A safety check failed, usually the reconciliation. The automatic service stops touching that throw: funds stay where they are and no payout runs until a person at the platform resolves it. The reason is shown on the page.</p></details>
          <details><summary>Who pays for the refund transactions?</summary><p>The operator. Refund amounts are not reduced by transaction costs.</p></details>
          <details><summary>Will the real coin have the same address as the placeholder?</summary><p>No. The real coin is a new pump.fun token. Its address appears on the launch page once it exists. Treat any other token using the launch's name as fake.</p></details>
          <p style={{ marginTop: 28 }}><Link to="/" className="btn primary">See throws</Link></p>
        </section>
      </article>
    </div>
  );
}
