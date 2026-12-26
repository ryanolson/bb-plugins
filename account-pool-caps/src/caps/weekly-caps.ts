import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Account, AccountQuota, AccountSummary } from "../contracts.js";
import { isUsageRestricted } from "../quota.js";
import { ACCOUNT_POOL_ACCOUNTS_CHANGED } from "../realtime.js";
import {
  CAPS_CHANGED,
  capsConfigSchema,
  spendReportMethod,
  type AccountSpend,
  type CapsConfig,
  type CapsPolicy,
  type CapsPolicyInput,
  type SpendReport,
} from "./contract.js";
import type { HubCaps } from "./hub-hooks.js";
import { capsRpcContract, spendRpcContract } from "./rpc.js";
import { SpendStore, type SpendRow } from "./spend-store.js";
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

/** `/v1/messages/count_tokens` and the image routes bill no tokens here. */
function usageFormat(requestUrl: string): UsageFormat | null {
  const { pathname } = new URL(requestUrl);
  if (pathname.endsWith("/v1/messages")) return "anthropic-messages";
  if (pathname.endsWith("/v1/responses")) return "openai-responses";
  return null;
}

export class WeeklyCaps implements HubCaps {
  private calendar: WeekCalendar;
  private spentThisWeek = new Map<string, { firstDay: string; usd: number }>();
  private saving: Promise<void> = Promise.resolve();

  private constructor(
    private readonly bb: BbPluginApi,
    private readonly spend: SpendStore,
    private readonly now: () => number,
    private config: CapsConfig,
  ) {
    this.calendar = new WeekCalendar(config.timeZone, config.weekStartsOn);
  }

  static async create(
    bb: BbPluginApi,
    db: ReturnType<BbPluginApi["storage"]["database"]>,
    now: () => number,
  ): Promise<WeeklyCaps> {
    const config = capsConfigSchema.parse(
      (await bb.storage.kv.get(CONFIG_KEY)) ?? {},
    );
    return new WeeklyCaps(bb, new SpendStore(db), now, config);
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
    const week = this.calendar.weekOf(now);
    try {
      return this.spentUsd(accountId, week) >= cap ? week.endsAt : null;
    } catch (error) {
      // Accounting must not stop requests, so an unreadable count is no cap.
      this.warn("read", error);
      return null;
    }
  }

  meter(account: Account, requestUrl: string, response: Response): Response {
    const format = response.ok ? usageFormat(requestUrl) : null;
    return format === null
      ? response
      : meterResponse(response, format, (usage) => this.record(account, usage));
  }

  policy(): CapsPolicy {
    const { weeklyCapsUsd: _caps, ...policy } = this.config;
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

  report(accounts: readonly AccountSummary[]): SpendReport {
    const now = this.now();
    const week = this.calendar.weekOf(now);
    const rows = this.spend.rows(week.firstDay, week.nextFirstDay);
    return {
      weekStartsAt: week.startsAt,
      weekEndsAt: week.endsAt,
      policy: this.policy(),
      accounts: accounts.map((account) =>
        this.accountSpend(
          account,
          rows.filter((row) => row.accountId === account.id),
          now,
        ),
      ),
    };
  }

  /** Daily rows for this week and the `weeks - 1` weeks before it. */
  history(weeks: number): SpendRow[] {
    let first = this.calendar.weekOf(this.now());
    const { nextFirstDay } = first;
    for (let index = 1; index < weeks; index += 1)
      first = this.calendar.weekOf(first.startsAt - 1);
    return this.spend.rows(first.firstDay, nextFirstDay);
  }

  registerRpc(listAccounts: () => Promise<AccountSummary[]>): void {
    this.bb.rpc.register(
      spendRpcContract,
      { [spendReportMethod]: async () => this.report(await listAccounts()) },
      {
        experimental_discoverable: true,
        experimental_description:
          "Estimated spend this week and weekly cap of each Account Pooler account.",
      },
    );
    this.bb.rpc.register(capsRpcContract, {
      "caps.setAccount": async ({ accountId, weeklyCapUsd }) => {
        await this.setAccountCap(accountId, weeklyCapUsd);
        return null;
      },
      "caps.setPolicy": (input) => this.setPolicy(input),
    });
  }

  private accountSpend(
    account: AccountSummary,
    rows: readonly SpendRow[],
    now: number,
  ): AccountSpend {
    return {
      accountId: account.id,
      provider: account.provider,
      label: account.label,
      enabled: account.enabled,
      active: account.active,
      status: account.status,
      limits: account.limitWindows
        .filter(({ resetAt }) => resetAt === null || resetAt > now)
        .map(({ windowMinutes, utilization }) => ({
          windowMinutes,
          utilization,
        })),
      weeklyCapUsd: this.config.weeklyCapsUsd[account.id] ?? null,
      spentUsd: sum(rows, (row) => row.usd),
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
      requests: sum(rows, (row) => row.requests),
      incompleteRequests: sum(rows, (row) => row.incompleteRequests),
      unpricedModels: [
        ...new Set(rows.filter((row) => !row.priced).map((row) => row.model)),
      ],
    };
  }

  private record(account: Account, usage: ResponseUsage): void {
    try {
      const now = this.now();
      const wasCapped = this.cappedUntil(account.id, now) !== null;
      this.spend.record(this.calendar.dayOf(now), account, usage);
      this.spentThisWeek.delete(account.id);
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

  private spentUsd(accountId: string, week: Week): number {
    const known = this.spentThisWeek.get(accountId);
    if (known?.firstDay === week.firstDay) return known.usd;
    const total = sum(
      this.spend.rows(week.firstDay, week.nextFirstDay, accountId),
      (row) => row.usd,
    );
    // Whole millionths, because 0.1 + 0.7 is below a cap of 0.8.
    const usd = Math.round(total * 1_000_000) / 1_000_000;
    this.spentThisWeek.set(accountId, { firstDay: week.firstDay, usd });
    return usd;
  }

  /** One change at a time, so that two edits at once both survive. */
  private update(change: (config: CapsConfig) => CapsConfig): Promise<void> {
    const saved = this.saving.then(async () => {
      const config = capsConfigSchema.parse(change(this.config));
      await this.bb.storage.kv.set(CONFIG_KEY, config);
      this.config = config;
      this.calendar = new WeekCalendar(config.timeZone, config.weekStartsOn);
      this.spentThisWeek.clear();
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
