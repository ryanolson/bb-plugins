import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { providerSchema, type PoolProvider } from "../contracts.js";
import {
  costUsd,
  isPriced,
  RATES,
  rateFor,
  type TokenCounts,
} from "./prices.js";
import type { ResponseUsage } from "./usage-meter.js";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** Model name for responses that ended without any usage. */
const UNMETERED_MODEL = "unmetered";

/**
 * How long the time of each request is kept. Longer than any limit window: the
 * longest is a month.
 */
const RECENT_MS = 35 * 24 * 60 * 60 * 1_000;

const COUNTS = `input, cache_read, cache_write_short, cache_write_long, output,
  requests, incomplete`;

const usageSchema = z.object({
  provider: providerSchema,
  model: z.string(),
  rate: z.enum(RATES),
  input: z.number(),
  cache_read: z.number(),
  cache_write_short: z.number(),
  cache_write_long: z.number(),
  output: z.number(),
  requests: z.number(),
  incomplete: z.number(),
});

const rowSchema = usageSchema.extend({
  day: z.string(),
  account_id: z.string(),
});

const bumpRowSchema = z.object({
  accountId: z.string(),
  usd: z.number(),
  at: z.number(),
  note: z.string().nullable(),
});

export type Bump = z.infer<typeof bumpRowSchema>;

export interface ModelSpend {
  provider: PoolProvider;
  model: string;
  rate: (typeof RATES)[number];
  tokens: TokenCounts;
  requests: number;
  incompleteRequests: number;
  usd: number;
  priced: boolean;
}

export interface SpendRow extends ModelSpend {
  day: string;
  accountId: string;
}

function priced(row: z.infer<typeof usageSchema>): ModelSpend {
  const tokens = {
    input: row.input,
    cacheRead: row.cache_read,
    cacheWriteShort: row.cache_write_short,
    cacheWriteLong: row.cache_write_long,
    output: row.output,
  };
  return {
    provider: row.provider,
    model: row.model,
    rate: row.rate,
    tokens,
    requests: row.requests,
    incompleteRequests: row.incomplete,
    usd: costUsd(row.provider, row.model, row.rate, tokens),
    priced: row.model === UNMETERED_MODEL || isPriced(row.provider, row.model),
  };
}

export class SpendStore {
  /** `endOfDay` gives a time to usage that was recorded with only its day. */
  constructor(
    private readonly db: Database,
    endOfDay: (day: string) => number,
  ) {
    // Not in QUOTA_MIGRATIONS: bb numbers that list by position, so an entry
    // of ours would take the number of upstream's next migration.
    db.exec(`CREATE TABLE IF NOT EXISTS caps_usage (
      day TEXT NOT NULL,
      account_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      rate TEXT NOT NULL,
      input INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_write_short INTEGER NOT NULL DEFAULT 0,
      cache_write_long INTEGER NOT NULL DEFAULT 0,
      output INTEGER NOT NULL DEFAULT 0,
      requests INTEGER NOT NULL DEFAULT 0,
      incomplete INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, account_id, model, rate)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS caps_bumps (
      id INTEGER PRIMARY KEY,
      account_id TEXT NOT NULL,
      usd REAL NOT NULL,
      at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      note TEXT
    )`);
    db.transaction(() => this.addRecentTable(endOfDay))();
  }

  /** The same usage by time, because a limit window can start at any time. */
  private addRecentTable(endOfDay: (day: string) => number): void {
    const known = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE name = 'caps_recent'")
      .get();
    if (known !== undefined) return;
    this.db.exec(`CREATE TABLE caps_recent (
      at INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      rate TEXT NOT NULL,
      input INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write_short INTEGER NOT NULL,
      cache_write_long INTEGER NOT NULL,
      output INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      incomplete INTEGER NOT NULL,
      PRIMARY KEY (at, account_id, model, rate)
    ) WITHOUT ROWID`);
    const days = z
      .array(z.object({ day: z.string() }))
      .parse(this.db.prepare("SELECT DISTINCT day FROM caps_usage").all());
    const copy = this.db.prepare(
      `INSERT INTO caps_recent
         SELECT ?, account_id, provider, model, rate, ${COUNTS}
         FROM caps_usage WHERE day = ?`,
    );
    for (const { day } of days) copy.run(endOfDay(day), day);
  }

  record(
    at: number,
    day: string,
    account: { id: string; provider: PoolProvider },
    usage: ResponseUsage,
  ): void {
    const entries =
      usage.entries.length > 0
        ? usage.entries
        : [
            {
              model: UNMETERED_MODEL,
              fast: false,
              input: 0,
              cacheRead: 0,
              cacheWriteShort: 0,
              cacheWriteLong: 0,
              output: 0,
            },
          ];
    const adder = (table: string, time: string) =>
      this.db.prepare(
        `INSERT INTO ${table} (
        ${time}, account_id, provider, model, rate, ${COUNTS}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (${time}, account_id, model, rate) DO UPDATE SET
        input = input + excluded.input,
        cache_read = cache_read + excluded.cache_read,
        cache_write_short = cache_write_short + excluded.cache_write_short,
        cache_write_long = cache_write_long + excluded.cache_write_long,
        output = output + excluded.output,
        requests = requests + excluded.requests,
        incomplete = incomplete + excluded.incomplete`,
      );
    const addDay = adder("caps_usage", "day");
    const addRecent = adder("caps_recent", "at");
    this.db.transaction(() => {
      for (const [index, entry] of entries.entries()) {
        const values = [
          account.id,
          account.provider,
          entry.model,
          rateFor(account.provider, entry.model, entry.fast, entry),
          entry.input,
          entry.cacheRead,
          entry.cacheWriteShort,
          entry.cacheWriteLong,
          entry.output,
          index === 0 ? 1 : 0,
          index === 0 && !usage.complete ? 1 : 0,
        ];
        addDay.run(day, ...values);
        addRecent.run(at, ...values);
      }
      this.db
        .prepare("DELETE FROM caps_recent WHERE at < ?")
        .run(at - RECENT_MS);
    })();
  }

  addBump({ accountId, usd, at, note }: Bump, expiresAt: number): void {
    this.db
      .prepare(
        "INSERT INTO caps_bumps (account_id, usd, at, expires_at, note) VALUES (?, ?, ?, ?, ?)",
      )
      .run(accountId, usd, at, expiresAt, note);
  }

  /** The bumps that still count at `now`, oldest first. */
  activeBumps(now: number): Bump[] {
    return this.bumps("expires_at > ?", now);
  }

  bumpsSince(from: number): Bump[] {
    return this.bumps("at >= ?", from);
  }

  /** Moves the end of the active bumps when the week itself changes. */
  expireBumpsAt(expiresAt: number, now: number): void {
    this.db
      .prepare("UPDATE caps_bumps SET expires_at = ? WHERE expires_at > ?")
      .run(expiresAt, now);
  }

  private bumps(condition: string, value: number): Bump[] {
    return z.array(bumpRowSchema).parse(
      this.db
        .prepare(
          `SELECT account_id AS accountId, usd, at, note FROM caps_bumps
             WHERE ${condition} ORDER BY id`,
        )
        .all(value),
    );
  }

  /** Rows from `firstDay` up to, but not including, `endDay`. */
  rows(firstDay: string, endDay: string, accountId?: string): SpendRow[] {
    const rows = z.array(rowSchema).parse(
      this.db
        .prepare(
          `SELECT * FROM caps_usage
             WHERE day >= ? AND day < ? AND (? IS NULL OR account_id = ?)
             ORDER BY day, account_id, model, rate`,
        )
        .all(firstDay, endDay, accountId ?? null, accountId ?? null),
    );
    return rows.map((row) => ({
      ...priced(row),
      day: row.day,
      accountId: row.account_id,
    }));
  }

  /** What one account used since `from`, at most `RECENT_MS` ago. */
  since(accountId: string, from: number): ModelSpend[] {
    return z
      .array(usageSchema)
      .parse(
        this.db
          .prepare(
            `SELECT provider, model, rate,
               SUM(input) AS input, SUM(cache_read) AS cache_read,
               SUM(cache_write_short) AS cache_write_short,
               SUM(cache_write_long) AS cache_write_long,
               SUM(output) AS output, SUM(requests) AS requests,
               SUM(incomplete) AS incomplete
             FROM caps_recent WHERE at >= ? AND account_id = ?
             GROUP BY provider, model, rate ORDER BY model, rate`,
          )
          .all(from, accountId),
      )
      .map(priced);
  }
}
