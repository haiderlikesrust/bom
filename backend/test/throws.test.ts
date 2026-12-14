import { describe, expect, it } from "vitest";
import { buildServer, rateLimiter } from "../src/api/server";
import { parseConfig as config } from "../src/core/config";
import { creatorBondLamports, parseThrowInput, sniffImage, throwId, throwProblems, type ExpectedThrow, type ObservedThrow } from "../src/throws/input";
import { launchSetup } from "../src/throws/service";
import { freshDb, newLaunch, SHAPE } from "./helpers";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const WALLET = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const form = (over: Record<string, unknown> = {}) => ({
  wallet: WALLET, name: "Sun  Bird", symbol: "$sunbird", description: " A bird. ", website: "https://sunbird.example/",
  xUrl: "https://x.com/i/communities/123", image: `data:image/png;base64,${PNG.toString("base64")}`, ...over,
});

describe("what a creator types", () => {
  it("is cleaned up and accepted", () => {
    const t = parseThrowInput(form());
    expect(t).toMatchObject({ wallet: WALLET, name: "Sun Bird", symbol: "SUNBIRD", description: "A bird.", website: "https://sunbird.example/", xUrl: "https://x.com/i/communities/123" });
    expect(t.image.mime).toBe("image/png");
    expect(t.image.id).toMatch(/^[0-9a-f]{40}$/);
    expect(t.image.bytes.equals(PNG)).toBe(true);
  });

  it("treats links as optional and the X link as any x.com page, not only a profile", () => {
    expect(parseThrowInput(form({ website: "", xUrl: undefined }))).toMatchObject({ website: null, xUrl: null });
    expect(parseThrowInput(form({ xUrl: "https://twitter.com/sunbird/status/1" })).xUrl).toBe("https://twitter.com/sunbird/status/1");
  });

  it.each([
    [{ wallet: "nope" }, /wallet/i],
    [{ name: " " }, /name/],
    [{ name: "x".repeat(33) }, /name is too long/],
    [{ symbol: "A" }, /ticker/],
    [{ symbol: "TOO-LONG-TICKER" }, /ticker/],
    [{ description: "d".repeat(601) }, /description/],
    [{ website: "http://plain.example" }, /https/],
    [{ website: "javascript:alert(1)" }, /https/],
    [{ website: "https://user:pw@site.example" }, /plain https/],
    [{ xUrl: "https://x.com.evil.example/a" }, /x\.com/],
    [{ image: "" }, /Add an image/],
    [{ image: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>").toString("base64") }, /PNG, JPEG, GIF or WebP/],
    [{ image: Buffer.alloc(2 * 1024 * 1024 + 1, 1).toString("base64") }, /too large/],
  ])("refuses %j", (over, message) => {
    expect(() => parseThrowInput(form(over))).toThrow(message);
  });

  it("recognises images by content, whatever they claim to be", () => {
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImage(Buffer.from("GIF89a...."))).toBe("image/gif");
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(Buffer.from("<html><script>alert(1)</script>"))).toBeNull();
    expect(sniffImage(Buffer.from("%PDF-1.7"))).toBeNull();
  });

  it("makes url-safe ids from the ticker", () => {
    expect(throwId("SUNBIRD", () => 0)).toBe("sunbird-aaaaa");
    expect(throwId("AB")).toMatch(/^ab-[a-z2-9]{5}$/);
  });
});

describe("the creator's refund bond", () => {
  it("covers the share of pool fees that never comes back, even when the throw sells out", () => {
    // Buyers are refunded principal plus the pool fee; Meteora keeps 20% of that fee for good.
    const feePaid = (SHAPE.selloutLamports * 50n) / 10_000n;
    const lost = (feePaid * 20n) / 100n + 1n;
    const bond = creatorBondLamports(SHAPE.selloutLamports, 50);
    expect(bond).toBeGreaterThan(lost);
    expect(bond).toBeLessThan(lost * 2n);
    expect(creatorBondLamports(SHAPE.selloutLamports, 0)).toBe(0n);
  });
});

describe("the checks before a throw is listed", () => {
  const e: ExpectedThrow = {
    mint: "Mint", treasury: "Treasury", freezer: "Freezer", supply: 793_100_000_000_000n, decimals: 6, sqrtMinPrice: 10n, sqrtMaxPrice: 90n,
    liquidity: 5_000n, pool: "Pool", wsolMint: "Wsol",
  };
  const good = (): ObservedThrow => ({
    mint: { supply: e.supply, decimals: 6, mintAuthority: null, freezeAuthority: "Freezer" },
    metadataUpdateAuthority: "Treasury",
    pool: { tokenAMint: "Mint", tokenBMint: "Wsol", sqrtMinPrice: 10n, sqrtMaxPrice: 90n, liquidity: 5_000n, collectFeeMode: 1, protocolFeePercent: 20 },
    position: { pool: "Pool", liquidity: 5_000n },
    positionNftOwner: "Treasury",
  });

  it("pass a throw that is exactly what was prepared", () => {
    expect(throwProblems(e, good())).toEqual([]);
  });

  const cases: [string, (o: ObservedThrow) => void, RegExp][] = [
    ["a creator who kept the power to mint more", (o) => { o.mint!.mintAuthority = "Creator"; }, /still be minted/],
    ["a creator who kept the power to unfreeze", (o) => { o.mint!.freezeAuthority = "Creator"; }, /freeze authority/],
    ["extra supply", (o) => { o.mint!.supply += 1n; }, /supply/],
    ["tokens held back from the pool", (o) => { o.pool!.liquidity = 4_999n; o.position!.liquidity = 4_999n; }, /pool liquidity/],
    ["a different price range", (o) => { o.pool!.sqrtMaxPrice = 91n; }, /price range/],
    ["a pool for another token", (o) => { o.pool!.tokenAMint = "Other"; }, /does not pair/],
    ["fees taken in the placeholder", (o) => { o.pool!.collectFeeMode = 0; }, /fee in SOL/],
    ["a protocol share the bond does not cover", (o) => { o.pool!.protocolFeePercent = 50; }, /protocol fee share/],
    ["liquidity the creator still owns", (o) => { o.positionNftOwner = "Creator"; }, /not owned by the platform's treasury/],
    ["someone else's liquidity in the pool", (o) => { o.position!.liquidity = 4_000n; }, /does not own/],
    ["a position in another pool", (o) => { o.position!.pool = "Elsewhere"; }, /another pool/],
    ["metadata the creator can rewrite", (o) => { o.metadataUpdateAuthority = "Creator"; }, /metadata/],
    ["a missing pool", (o) => { o.pool = null; o.position = null; o.positionNftOwner = null; }, /pool does not exist/],
    ["a missing token", (o) => { o.mint = null; }, /token does not exist/],
  ];
  it.each(cases)("refuse %s", (_name, mutate, message) => {
    const o = good();
    mutate(o);
    expect(throwProblems(e, o).join("; ")).toMatch(message);
  });
});

describe("the launch API without a chain connection", () => {
  it("says launching is off, and refuses to start a throw", async () => {
    const db = await freshDb();
    const app = await buildServer(db, config({}));
    const cfg = (await app.inject({ url: "/api/config" })).json();
    expect(cfg.launch).toMatchObject({ enabled: false, reason: "demo", durationMinutes: 60 });
    const res = await app.inject({ method: "POST", url: "/api/throws", payload: form() });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/off in the demo/);
    expect((await db.query(`SELECT 1 FROM images`)).rows).toHaveLength(0);
    expect((await app.inject({ url: "/api/throws/terms" })).statusCode).toBe(400);
  });

  it("needs the treasury's and the freeze authority's addresses before it switches on, and never a key", () => {
    const FREEZER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    expect(launchSetup(config({}))).toBeNull();
    expect(launchSetup(config({ TREASURY_PUBKEY: WALLET }))).toBeNull();
    expect(launchSetup(config({ FREEZER_PUBKEY: FREEZER }))).toBeNull();
    const s = launchSetup(config({ TREASURY_PUBKEY: WALLET, FREEZER_PUBKEY: FREEZER }));
    expect(s?.treasury.toBase58()).toBe(WALLET);
    expect(s?.freezer.toBase58()).toBe(FREEZER);
    // One wallet doing both jobs would put the key that moves funds on the watcher.
    expect(() => launchSetup(config({ TREASURY_PUBKEY: WALLET, FREEZER_PUBKEY: WALLET }))).toThrow(/two different wallets/);
  });

  it("serves an uploaded image from the database and builds the real coin's metadata from the form", async () => {
    const db = await freshDb();
    await newLaunch(db, "sunbird-aaaaa");
    const id = "ab".repeat(20);
    await db.query(`INSERT INTO images (id, mime, bytes, size) VALUES ($1,'image/png',$2,$3)`, [id, PNG, PNG.length]);
    await db.query(`UPDATE launches SET description='A bird.', website='https://sunbird.example/', x_url='https://x.com/sunbird', image_id=$1 WHERE id='sunbird-aaaaa'`, [id]);
    const app = await buildServer(db, config({ PUBLIC_BASE_URL: "https://site.example" }));

    const img = await app.inject({ url: `/api/images/${id}` });
    expect(img.statusCode).toBe(200);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(img.headers["x-content-type-options"]).toBe("nosniff");
    expect(img.headers["cache-control"]).toContain("immutable");
    expect(img.rawPayload.equals(PNG)).toBe(true);
    expect((await app.inject({ url: `/api/images/${"cd".repeat(20)}` })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/images/..%2Fetc` })).statusCode).toBe(404);

    expect((await app.inject({ url: "/api/launches/sunbird-aaaaa/coin.json" })).json()).toEqual({
      name: "Test", symbol: "TEST", description: "A bird.", image: `https://site.example/api/images/${id}`, showName: true,
      createdOn: "https://site.example", twitter: "https://x.com/sunbird", website: "https://sunbird.example/",
    });
    const one = (await app.inject({ url: "/api/launches/sunbird-aaaaa" })).json();
    expect(one).toMatchObject({ description: "A bird.", website: "https://sunbird.example/", xUrl: "https://x.com/sunbird", image: `/api/images/${id}` });
  });
});

describe("the limit on starting throws", () => {
  it("lets a few through per visitor, then makes them wait for the window to pass", () => {
    const ok = rateLimiter(2, 1_000);
    expect([ok("a", 0), ok("a", 10), ok("a", 20), ok("b", 20)]).toEqual([true, true, false, true]);
    expect(ok("a", 1_011)).toBe(true);
  });
});

describe("the watcher that follows every throw", () => {
  it("starts watching a throw when it is listed and stops when it is finished", async () => {
    const { Supervisor } = await import("../src/watcher/supervisor");
    const db = await freshDb();
    const events: string[] = [];
    const sup = new Supervisor(db, "mainnet-beta", (id) => ({
      start: async () => { if (id === "broken") throw new Error("freezer mismatch"); events.push(`start ${id}`); },
      stop: async () => { events.push(`stop ${id}`); },
    }), () => undefined);
    const add = (id: string, status: string, pool: string | null, cluster = "mainnet-beta") => db.query(
      `INSERT INTO launches (id, name, symbol, cluster, status, pool, deadline, target_lamports, sellout_lamports)
       VALUES ($1,'T','T',$2,$3,$4, now() + interval '1 hour', 1, 1)`, [id, cluster, status, pool]);
    await add("open", "live", "PoolA");
    await add("draft", "draft", null);
    await add("old", "refunded", "PoolB");
    await add("sim", "live", "PoolC", "simulated");
    await add("broken", "live", "PoolD");

    await sup.sync(0);
    expect(sup.watching).toEqual(["open"]);

    // A creator opens a throw on the launch page: it is picked up with no restart and no configuration.
    await db.query(`UPDATE launches SET status='live', pool='PoolE' WHERE id='draft'`);
    await sup.sync(1_000);
    expect(sup.watching).toEqual(["draft", "open"]);

    await db.query(`UPDATE launches SET status='refunded' WHERE id='open'`);
    await sup.sync(2_000);
    expect(sup.watching).toEqual(["draft"]);
    expect(events).toEqual(["start open", "stop broken", "start draft", "stop open"]);

    // The throw that failed to start is retried a minute later, not on every pass.
    await db.query(`UPDATE launches SET status='live' WHERE id='broken'`);
    await sup.sync(3_000);
    expect(events.filter((e) => e === "stop broken")).toHaveLength(1);
    await sup.sync(61_000);
    expect(events.filter((e) => e === "stop broken")).toHaveLength(2);
    await sup.stop();
    expect(sup.watching).toEqual([]);
  });
});
