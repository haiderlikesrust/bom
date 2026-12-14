import type { Db } from "../db/db";

/** The part of a watcher the supervisor needs. */
export interface Watching {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Once a throw is fully refunded or fully airdropped there is nothing left to record or freeze. */
const FINISHED = ["draft", "refunded", "complete"];
const RETRY_FAILED_MS = 60_000;

/**
 * Follows every throw on this cluster without being told about each one: it
 * starts a watcher as soon as a throw is listed (including ones creators open
 * themselves on the launch page) and stops it when the throw is finished.
 */
export class Supervisor {
  private readonly running = new Map<string, Watching>();
  private readonly failedAt = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private syncing = false;

  constructor(
    private readonly db: Db, private readonly cluster: string, private readonly make: (launchId: string) => Watching,
    private readonly log: (msg: string) => void = (m) => console.log(`[watcher] ${m}`),
  ) {}

  get watching(): string[] {
    return [...this.running.keys()].sort();
  }

  /** Brings the set of running watchers in line with the database. Safe to call as often as you like. */
  async sync(now = Date.now()): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const r = await this.db.query<{ id: string }>(
        `SELECT id FROM launches WHERE cluster=$1 AND pool IS NOT NULL AND status <> ALL($2::text[]) ORDER BY created_at`,
        [this.cluster, FINISHED]);
      const wanted = new Set(r.rows.map((x) => x.id));
      for (const [id, w] of this.running) {
        if (wanted.has(id)) continue;
        this.running.delete(id);
        await w.stop().catch(() => undefined);
        this.log(`${id}: finished, no longer watching`);
      }
      for (const id of wanted) {
        if (this.running.has(id) || now - (this.failedAt.get(id) ?? -Infinity) < RETRY_FAILED_MS) continue;
        const w = this.make(id);
        try {
          await w.start();
          this.running.set(id, w);
          this.failedAt.delete(id);
        } catch (e) {
          // One throw that cannot be watched must not stop the others; it is retried a minute later.
          this.failedAt.set(id, now);
          await w.stop().catch(() => undefined);
          this.log(`${id}: could not start watching, will retry: ${(e as Error).message}`);
        }
      }
    } finally {
      this.syncing = false;
    }
  }

  async start(intervalMs = 4_000): Promise<void> {
    await this.sync();
    this.timer = setInterval(() => void this.sync().catch((e) => this.log(`sync error: ${(e as Error).message}`)), intervalMs);
    this.log(`following every throw on ${this.cluster} (${this.running.size} now)`);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await Promise.all([...this.running.values()].map((w) => w.stop().catch(() => undefined)));
    this.running.clear();
  }
}
