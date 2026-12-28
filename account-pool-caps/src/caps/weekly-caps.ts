import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  providerSchema,
  type Account,
  type AccountQuota,
  type AccountSummary,
  type ModelFamily,
  type PoolProvider,
} from "../contracts.js";
import { isQuotaExhausted, isUsageRestricted } from "../quota.js";
import { ACCOUNT_POOL_ACCOUNTS_CHANGED } from "../realtime.js";
import {
  CAPS_CHANGED,
  capsConfigSchema,
  spendReportMethod,
  type AccountSpend,
  type CapsConfig,
  type CapsPolicy,
  type CapsPolicyInput,
  type ProviderRouting,
  type SpendReport,
  type SpendTotals,
  type Stage,
} from "./contract.js";
import type { HubCaps } from "./hub-hooks.js";
import { capsRpcContract, spendRpcContract } from "./rpc.js";
import {
  SpendStore,
  type Bump,
  type ModelSpend,
  type SpendRow,
} from "./spend-store.js";
import { defaultStages, placements } from "./stages.js";
import {
  meterResponse,
  type ResponseUsage,
  type UsageFormat,
} from "./usage-meter.js";
import { WeekCalendar, type Week } from "./week.js";

const CONFIG_KEY = "weekly-caps";
export const WEEKLY_CAP_REASON = "weekly_spend_cap";

function sum<T>(items: readonly T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}

/** Whole millionths, because 0.1 + 0.7 is below a cap of 0.8. */
function micros(usd: number): number {
  return Math.round(usd * 1_000_000) / 1_000_000;
}

function spendTotals(rows: readonly ModelSpend[]): SpendTotals {
  return {
    spentUsd: sum(rows, (row) => row.usd),
    requests: sum(rows, (row) => row.requests),
    incompleteRequests: sum(rows, (row) => row.incompleteRequests),
    unpricedModels: [
      ...new Set(rows.filter((row) => !row.priced).map((row) => row.model)),
    ],
  };
}

interface WeekTotals {
  firstDay: string;
  spentUsd: number;
  bumpUsd: number;
}

/** `/v1/messages/count_tokens` and the image routes bill no tokens here. */
function usageFormat(requestUrl: string): UsageFormat | null {
  const { pathname } = new URL(requestUrl);
  if (pathname.endsWith("/v1/messages")) return "anthropic-messages";
  if (pathname.endsWith("/v1/responses")) return "openai-responses";
  return null;
}

export class WeeklyCaps implements HubCaps {
  private calendar: WeekCalendar;
  private thisWeek = new Map<string, WeekTotals>();
  private saving: Promise<void> = Promise.resolve();
  private readonly spend: SpendStore;

  private constructor(
    private readonly bb: BbPluginApi,
    db: ReturnType<BbPluginApi["storage"]["database"]>,
    private readonly now: () => number,
    private config: CapsConfig,
  ) {
    this.calendar = new WeekCalendar(config.timeZone, config.weekStartsOn);
    this.spend = new SpendStore(db, (day) =>
      Math.min(this.calendar.endOfDay(day), now()),
    );
  }

  static async create(
    bb: BbPluginApi,
    db: ReturnType<BbPluginApi["storage"]["database"]>,
    now: () => number,
  ): Promise<WeeklyCaps> {
    const config = capsConfigSchema.parse(
      (await bb.storage.kv.get(CONFIG_KEY)) ?? {},
    );
    return new WeeklyCaps(bb, db, now, config);
  }

  restrict(quota: AccountQuota, now: number, pinned: boolean): AccountQuota {
    const until = this.cappedUntil(quota.accountId, now);
    if (until === null) return quota;
    if (pinned && this.config.pinnedConversations === "finish") return quota;
    const provider = isUsageRestricted(quota, now)
      ? quota.usageRestriction
      : null;
    if (provider !== null && provider.resetAt === null) return quota;
    return {
      ...quota,
      usageRestriction: {
        reason: WEEKLY_CAP_REASON,
        resetAt: Math.max(until, provider?.resetAt ?? 0),
      },
    };
  }

  cappedUntil(accountId: string, now: number): number | null {
    const cap = this.config.weeklyCapsUsd[accountId];
    if (cap === undefined) return null;
    const totals = this.totals(accountId, now);
    return totals !== null && totals.spentUsd >= micros(cap + totals.bumpUsd)
      ? this.calendar.weekOf(now).endsAt
      : null;
  }

  tiers<T extends { account: Account; quota: AccountQuota }>(
    provider: PoolProvider,
    accounts: readonly Account[],
    serving: readonly T[],
    family: ModelFamily | null,
    now: number,
  ): T[][] | null {
    const stages = this.stagesOf(provider, accounts);
    return stages === null
      ? null
      : placements(
          stages,
          serving,
          (id, percent) => this.isBelow(id, percent, now),
          family,
          now,
        ).map(({ candidate }) => [candidate]);
  }

  meter(account: Account, requestUrl: string, response: Response): Response {
    const format = response.ok ? usageFormat(requestUrl) : null;
    return format === null
      ? response
      : meterResponse(response, format, (usage) => this.record(account, usage));
  }

  policy(): CapsPolicy {
    const { weeklyCapsUsd: _caps, stages: _stages, ...policy } = this.config;
    return policy;
  }

  async setPolicy(input: CapsPolicyInput): Promise<CapsPolicy> {
    await this.update((config) => ({ ...config, ...input }));
    return this.policy();
  }

  async setAccountCap(accountId: string, usd: number | null): Promise<void> {
    await this.update((config) => {
      const { [accountId]: _previous, ...others } = config.weeklyCapsUsd;
      return {
        ...config,
        weeklyCapsUsd: usd === null ? others : { ...others, [accountId]: usd },
      };
    });
  }

  async setStages(
    provider: PoolProvider,
    stages: Stage[] | null,
  ): Promise<void> {
    await this.update((config) => {
      const { [provider]: _previous, ...others } = config.stages;
      return {
        ...config,
        stages: stages === null ? others : { ...others, [provider]: stages },
      };
    });
  }

  /** Raises one account's cap until the week ends. */
  bump(accountId: string, usd: number, note: string | null): void {
    if (this.config.weeklyCapsUsd[accountId] === undefined)
      throw new Error("This account has no weekly cap to raise.");
    const at = this.now();
    const earlier = sum(
      this.spend.activeBumps(at).filter((bump) => bump.accountId === accountId),
      (bump) => bump.usd,
    );
    if (micros(earlier + usd) < 0)
      throw new Error(
        `Only the $${earlier.toFixed(2)} bumped this week can be taken back.`,
      );
    this.spend.addBump(
      { accountId, usd, at, note: note || null },
      this.calendar.weekOf(at).endsAt,
    );
    this.thisWeek.delete(accountId);
    this.publishChange();
  }

  report(accounts: readonly AccountSummary[]): SpendReport {
    const now = this.now();
    const week = this.calendar.weekOf(now);
    const rows = this.spend.rows(week.firstDay, week.nextFirstDay);
    const bumps = this.spend.activeBumps(now);
    const routing = providerSchema.options
      .filter((provider) => accounts.some((item) => item.provider === provider))
      .map((provider) => this.routing(provider, accounts, now));
    return {
      weekStartsAt: week.startsAt,
      weekEndsAt: week.endsAt,
      policy: this.policy(),
      routing,
      accounts: accounts.map((account) => ({
        ...this.accountSpend(
          account,
          rows.filter((row) => row.accountId === account.id),
          bumps.filter((bump) => bump.accountId === account.id),
          now,
        ),
        active: routing.some(({ provider, stages, next }) =>
          stages.length === 0
            ? provider === account.provider && account.active
            : next?.accountId === account.id,
        ),
      })),
    };
  }

  /** Daily rows for this week and the `weeks - 1` weeks before it. */
  history(weeks: number): SpendRow[] {
    const { first, last } = this.weeks(weeks);
    return this.spend.rows(first.firstDay, last.nextFirstDay);
  }

  bumpHistory(weeks: number): Bump[] {
    return this.spend.bumpsSince(this.weeks(weeks).first.startsAt);
  }

  private weeks(count: number): { first: Week; last: Week } {
    const last = this.calendar.weekOf(this.now());
    let first = last;
    for (let index = 1; index < count; index += 1)
      first = this.calendar.weekOf(first.startsAt - 1);
    return { first, last };
  }

  private stagesOf(
    provider: PoolProvider,
    accounts: readonly Pick<Account, "id" | "priority" | "provider">[],
  ): Stage[] | null {
    return (
      this.config.stages[provider] ??
      defaultStages(
        accounts.filter((account) => account.provider === provider),
        (id) => this.config.weeklyCapsUsd[id] !== undefined,
      )
    );
  }

  /**
   * Whether the account spent less than that much of its cap without bumps. A
   * bump raises only the stages without a percentage, so other accounts are
   * still used before the extra money is.
   */
  private isBelow(accountId: string, percent: number, now: number): boolean {
    const cap = this.config.weeklyCapsUsd[accountId];
    const totals = cap === undefined ? null : this.totals(accountId, now);
    return (
      cap === undefined ||
      totals === null ||
      totals.spentUsd < micros((cap * percent) / 100)
    );
  }

  private routing(
    provider: PoolProvider,
    accounts: readonly AccountSummary[],
    now: number,
  ): ProviderRouting {
    const stages = this.stagesOf(provider, accounts);
    const ready = accounts
      .filter((item) => item.provider === provider && item.status === "ready")
      .map((item) => ({
        account: item,
        quota: { ...item, accountId: item.id },
      }));
    const [next] = placements(
      stages ?? [],
      ready.filter(({ quota }) => !isQuotaExhausted(quota, null, now)),
      (id, percent) => this.isBelow(id, percent, now),
      null,
      now,
    );
    // An account that needs paid extra usage is ready too, but serves last.
    const accountId = (next?.candidate ?? ready[0])?.account.id;
    return {
      provider,
      stages: stages ?? [],
      custom: this.config.stages[provider] !== undefined,
      next:
        stages === null || accountId === undefined
          ? null
          : { accountId, stage: next?.stage ?? null },
    };
  }

  registerRpc(listAccounts: () => Promise<AccountSummary[]>): void {
    this.bb.rpc.register(
      spendRpcContract,
      { [spendReportMethod]: async () => this.report(await listAccounts()) },
      {
        experimental_discoverable: true,
        experimental_description:
          "Estimated spend, weekly cap and provider limit windows of each Account Pooler account.",
      },
    );
    this.bb.rpc.register(capsRpcContract, {
      "caps.setAccount": async ({ accountId, weeklyCapUsd }) => {
        await this.setAccountCap(accountId, weeklyCapUsd);
        return null;
      },
      "caps.bump": ({ accountId, usd, note }) => {
        this.bump(accountId, usd, note);
        return null;
      },
      "caps.setStages": async ({ provider, stages }) => {
        await this.setStages(provider, stages);
        return null;
      },
      "caps.setPolicy": (input) => this.setPolicy(input),
    });
  }

  private accountSpend(
    account: AccountSummary,
    rows: readonly SpendRow[],
    bumps: readonly Bump[],
    now: number,
  ): Omit<AccountSpend, "active"> {
    const cap = this.config.weeklyCapsUsd[account.id] ?? null;
    const bumpUsd = micros(sum(bumps, (bump) => bump.usd));
    return {
      accountId: account.id,
      provider: account.provider,
      label: account.label,
      enabled: account.enabled,
      status: account.status,
      limits: account.limitWindows
        .filter(({ resetAt }) => resetAt === null || resetAt > now)
        .map(({ windowMinutes, utilization, resetAt }) => {
          const startsAt =
            resetAt === null || windowMinutes === null
              ? null
              : resetAt - windowMinutes * 60_000;
          return {
            windowMinutes,
            utilization,
            startsAt,
            resetAt,
            spend:
              startsAt === null
                ? null
                : spendTotals(this.spend.since(account.id, startsAt)),
          };
        }),
      weeklyCapUsd: cap,
      bumps: bumps.map(({ at, usd, note }) => ({ at, usd, note })),
      bumpUsd,
      effectiveCapUsd: cap === null ? null : micros(cap + bumpUsd),
      ...spendTotals(rows),
      cappedUntil: this.cappedUntil(account.id, now),
      tokens: {
        input: sum(rows, (row) => row.tokens.input),
        cacheRead: sum(rows, (row) => row.tokens.cacheRead),
        cacheWrite: sum(
          rows,
          ({ tokens }) => tokens.cacheWriteShort + tokens.cacheWriteLong,
        ),
        output: sum(rows, (row) => row.tokens.output),
      },
    };
  }

  private record(account: Account, usage: ResponseUsage): void {
    try {
      const now = this.now();
      const wasCapped = this.cappedUntil(account.id, now) !== null;
      this.spend.record(now, this.calendar.dayOf(now), account, usage);
      this.thisWeek.delete(account.id);
      if (wasCapped || this.cappedUntil(account.id, now) === null) return;
      this.bb.log.info(
        `Account Pooler ${account.provider} account ${account.id} reached its weekly cap.`,
      );
      this.publishChange();
    } catch (error) {
      // The client already has its answer, so a lost count is only logged.
      this.warn("record", error);
    }
  }

  private warn(action: "read" | "record", error: unknown): void {
    this.bb.log.warn(
      `Account Pooler could not ${action} token usage: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  /** Null when they cannot be read: accounting must not stop requests. */
  private totals(accountId: string, now: number): WeekTotals | null {
    const week = this.calendar.weekOf(now);
    const known = this.thisWeek.get(accountId);
    if (known?.firstDay === week.firstDay) return known;
    try {
      const rows = this.spend.rows(week.firstDay, week.nextFirstDay, accountId);
      const bumps = this.spend.activeBumps(now);
      const totals = {
        firstDay: week.firstDay,
        spentUsd: micros(sum(rows, (row) => row.usd)),
        bumpUsd: sum(
          bumps.filter((bump) => bump.accountId === accountId),
          (bump) => bump.usd,
        ),
      };
      this.thisWeek.set(accountId, totals);
      return totals;
    } catch (error) {
      this.warn("read", error);
      return null;
    }
  }

  /** One change at a time, so that two edits at once both survive. */
  private update(change: (config: CapsConfig) => CapsConfig): Promise<void> {
    const saved = this.saving.then(async () => {
      const config = capsConfigSchema.parse(change(this.config));
      await this.bb.storage.kv.set(CONFIG_KEY, config);
      this.config = config;
      this.calendar = new WeekCalendar(config.timeZone, config.weekStartsOn);
      const now = this.now();
      this.spend.expireBumpsAt(this.calendar.weekOf(now).endsAt, now);
      this.thisWeek.clear();
      this.publishChange();
    });
    this.saving = saved.catch(() => undefined);
    return saved;
  }

  private publishChange(): void {
    this.bb.realtime.publish(CAPS_CHANGED, {});
    this.bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {});
  }
}
