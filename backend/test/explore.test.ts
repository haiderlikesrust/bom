import { describe, expect, it } from "vitest";
import { parseExploreQuery } from "../src/api/explore";
import { buildServer } from "../src/api/server";
import { parseConfig as config } from "../src/core/config";
import type { Db } from "../src/db/db";
import { freshDb, newLaunch, SOL } from "./helpers";

let sig = 0;
async function swap(db: Db, launch: string, wallet: string, direction: "buy" | "sell", sol: bigint, fees = { lp: 0n, protocol: 0n }) {
  await db.query(
    `INSERT INTO swaps (launch_id, signature, event_index, slot, wallet, token_account, direction, sol_lamports, token_amount, lp_fee_lamports, protocol_fee_lamports)
     VALUES ($1,$2,0,$3,$4,$5,$6,$7,1000,$8,$9)`,
    [launch, `sig${++sig}`, sig, wallet, `${wallet}-ata`, direction, sol.toString(), fees.lp.toString(), fees.protocol.toString()]);
}

/** Five throws in different states, opened a minute apart, plus a draft that must never be listed. */
async function seeded() {
  const db = await freshDb();
  const rows: [string, string, string, string, number][] = [
    // id, name, symbol, status, minutes ago it opened
    ["sunb-aaaaa", "Sunbird", "SUNB", "live", 5],
    ["kite-bbbbb", "Paper Kite", "KITE", "live", 4],
    ["moth-ccccc", "Moth", "MOTH", "complete", 3],
    ["reed-ddddd", "Reed", "REED", "refunded", 2],
    ["100%-eeeee", "100% Legit", "LEGIT", "halted", 1],
    ["drft-fffff", "Draft", "DRFT", "draft", 0],
  ];
  for (const [id, name, symbol, status, ago] of rows) {
    await newLaunch(db, id);
    await db.query(
      `UPDATE launches SET name=$2, symbol=$3, status=$4, created_at = now() - ($5 || ' minutes')::interval,
         deadline = now() + ($5 || ' minutes')::interval WHERE id=$1`, [id, name, symbol, status, String(ago)]);
  }
  await db.query(`UPDATE launches SET placeholder_mint='MintSunbird1111', creator='CreatorWallet111', description='A bird.' WHERE id='sunb-aaaaa'`);
  await db.query(`UPDATE launches SET real_mint='RealMoth11111111' WHERE id='moth-ccccc'`);
  // Sunbird: two buyers, one of whom sold part back; fees come off what counts as raised.
  await swap(db, "sunb-aaaaa", "w1", "buy", 10n * SOL, { lp: 40_000_000n, protocol: 10_000_000n });
  await swap(db, "sunb-aaaaa", "w2", "buy", 5n * SOL);
  await swap(db, "sunb-aaaaa", "w1", "sell", 2n * SOL);
  // Paper Kite: three buyers, less SOL.
  for (const w of ["w1", "w2", "w3"]) await swap(db, "kite-bbbbb", w, "buy", SOL);
  await swap(db, "moth-ccccc", "w9", "buy", 80n * SOL);
  const app = await buildServer(db, config({}));
  const get = async (qs = "") => (await app.inject({ url: `/api/explore${qs}` })).json();
  return { db, app, get };
}

const ids = (page: { items: { id: string }[] }) => page.items.map((x) => x.id);

describe("the explore list", () => {
  it("lists every throw except drafts, newest first, with a count for each tab", async () => {
    const { get } = await seeded();
    const page = await get();
    expect(ids(page)).toEqual(["100%-eeeee", "reed-ddddd", "moth-ccccc", "kite-bbbbb", "sunb-aaaaa"]);
    expect(page.total).toBe(5);
    expect(page.counts).toEqual({ all: 5, open: 2, target: 1, refunded: 1, halted: 1 });
  });

  it("shows the same raised figure and buyer count as the throw's own page", async () => {
    const { app, get } = await seeded();
    const row = (await get("?q=sunbird")).items[0];
    const own = (await app.inject({ url: "/api/launches/sunb-aaaaa" })).json();
    expect(row.raisedLamports).toBe(own.raisedLamports);
    expect(row.raisedLamports).toBe((13n * SOL - 50_000_000n).toString());
    expect(row.buyers).toBe(own.buyers);
    expect(row.buyers).toBe(2);
    expect(row).toMatchObject({ name: "Sunbird", symbol: "SUNB", status: "live", description: "A bird.", image: null, realMint: null });
    const quiet = (await get("?q=reed")).items[0];
    expect(quiet).toMatchObject({ raisedLamports: "0", buyers: 0 });
  });

  it("filters by tab", async () => {
    const { get } = await seeded();
    expect(ids(await get("?status=open"))).toEqual(["kite-bbbbb", "sunb-aaaaa"]);
    expect(ids(await get("?status=target"))).toEqual(["moth-ccccc"]);
    expect(ids(await get("?status=refunded"))).toEqual(["reed-ddddd"]);
    const halted = await get("?status=halted");
    expect(ids(halted)).toEqual(["100%-eeeee"]);
    expect(halted.total).toBe(1);
    expect(halted.counts.all).toBe(5);
  });

  it("sorts by most raised, most buyers and ending soonest", async () => {
    const { get } = await seeded();
    expect(ids(await get("?sort=raised")).slice(0, 3)).toEqual(["moth-ccccc", "sunb-aaaaa", "kite-bbbbb"]);
    expect(ids(await get("?sort=buyers")).slice(0, 3)).toEqual(["kite-bbbbb", "sunb-aaaaa", "moth-ccccc"]);
    // Open throws lead, the one with least time left first; then the finished ones, newest first.
    expect(ids(await get("?sort=ending"))).toEqual(["kite-bbbbb", "sunb-aaaaa", "100%-eeeee", "reed-ddddd", "moth-ccccc"]);
  });

  it("searches by name, ticker, id and whole addresses", async () => {
    const { get } = await seeded();
    expect(ids(await get("?q=kite"))).toEqual(["kite-bbbbb"]);
    expect(ids(await get("?q=%24SUNB"))).toEqual(["sunb-aaaaa"]);
    expect(ids(await get("?q=ccccc"))).toEqual(["moth-ccccc"]);
    expect(ids(await get("?q=MintSunbird1111"))).toEqual(["sunb-aaaaa"]);
    expect(ids(await get("?q=CreatorWallet111"))).toEqual(["sunb-aaaaa"]);
    expect(ids(await get("?q=RealMoth11111111"))).toEqual(["moth-ccccc"]);
    // Part of an address is not a match, and a draft is never found.
    expect(ids(await get("?q=MintSunbird"))).toEqual([]);
    expect(ids(await get("?q=draft"))).toEqual([]);
    const none = await get("?q=nothing-like-this");
    expect(none).toMatchObject({ total: 0, items: [], counts: { all: 0, open: 0 } });
  });

  it("counts under each tab follow the search", async () => {
    const { get } = await seeded();
    const page = await get("?q=e&status=open");
    // "e" is in Paper Kite, Reed, 100% Legit and the ids ending in e; only the open ones are listed.
    expect(page.items.every((x: { status: string }) => x.status === "live")).toBe(true);
    expect(page.total).toBe(page.counts.open);
    expect(page.counts.all).toBeGreaterThan(page.counts.open);
  });

  it("treats % and _ in a search as plain characters and survives quotes", async () => {
    const { get } = await seeded();
    expect(ids(await get("?q=100%25"))).toEqual(["100%-eeeee"]);
    expect(ids(await get("?q=%25"))).toEqual(["100%-eeeee"]);
    expect(ids(await get("?q=_"))).toEqual([]);
    expect(ids(await get(`?q=${encodeURIComponent("'; DROP TABLE launches; --")}`))).toEqual([]);
    expect((await get()).total).toBe(5);
  });

  it("pages through the list", async () => {
    const { get } = await seeded();
    const first = await get("?limit=2");
    const second = await get("?limit=2&offset=2");
    const last = await get("?limit=2&offset=4");
    expect(first.total).toBe(5);
    expect([...ids(first), ...ids(second), ...ids(last)]).toEqual(["100%-eeeee", "reed-ddddd", "moth-ccccc", "kite-bbbbb", "sunb-aaaaa"]);
  });

  it("falls back to defaults for anything it does not understand", () => {
    expect(parseExploreQuery({ status: "everything", sort: "random", limit: "9999", offset: "-3", q: "  $bird  " }))
      .toEqual({ q: "bird", group: null, sort: "newest", offset: 0, limit: 240 });
    expect(parseExploreQuery({ limit: "abc", q: "x".repeat(200) })).toMatchObject({ limit: 24, offset: 0 });
    expect(parseExploreQuery({ q: "x".repeat(200) }).q).toHaveLength(64);
    expect(parseExploreQuery({})).toEqual({ q: "", group: null, sort: "newest", offset: 0, limit: 24 });
    // Names every object has are not groups or sort orders.
    expect(parseExploreQuery({ status: "toString", sort: "constructor" })).toMatchObject({ group: null, sort: "newest" });
  });
});

describe("the home page totals", () => {
  it("adds up every listed throw", async () => {
    const { db, app } = await seeded();
    await db.query(
      `INSERT INTO payout_runs (launch_id, kind, asset, manifest_hash, total_amount, item_count, chunk_count, status)
       VALUES ('reed-ddddd','refund','SOL','h1',7000000000,3,1,'done'), ('reed-ddddd','refund','SOL','h0',9000000000,3,1,'halted'),
              ('moth-ccccc','airdrop','RealMoth11111111','h2',123,1,1,'done')`);
    const stats = (await app.inject({ url: "/api/stats" })).json();
    expect(stats).toEqual({
      throws: 5, bonded: 1, buyers: 6, simulated: false,
      raisedLamports: (13n * SOL - 50_000_000n + 3n * SOL + 80n * SOL).toString(),
      refundedLamports: "7000000000",
    });
  });

  it("is all zeros on an empty site", async () => {
    const app = await buildServer(await freshDb(), config({}));
    expect((await app.inject({ url: "/api/stats" })).json()).toEqual({
      throws: 0, bonded: 0, buyers: 0, simulated: false, raisedLamports: "0", refundedLamports: "0",
    });
    expect((await app.inject({ url: "/api/explore" })).json()).toMatchObject({ total: 0, items: [] });
  });
});
