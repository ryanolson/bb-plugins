import type { AccountSpend, SpendTotals } from "./contract.js";

const MINUTES_PER_DAY = 1_440;

export interface LimitUse {
  window: string;
  minutes: number;
  percent: number;
  resetAt: number | null;
  spend: SpendTotals | null;
}

/** The provider limit windows whose use is known, shortest first. */
export function limitUses(account: AccountSpend): LimitUse[] {
  return account.limits
    .flatMap(({ windowMinutes: minutes, utilization, resetAt, spend }) =>
      utilization === null || minutes === null
        ? []
        : [
            {
              window:
                minutes % MINUTES_PER_DAY === 0
                  ? `${minutes / MINUTES_PER_DAY}d`
                  : `${Math.round(minutes / 60)}h`,
              minutes,
              percent: Math.round(utilization * 100),
              resetAt,
              spend,
            },
          ],
    )
    .sort((left, right) => left.minutes - right.minutes);
}

/**
 * The spend that describes the account: of the week of the caps for a capped
 * account, else of its longest limit window. An account with neither has only
 * the week.
 */
export function mainSpend(account: AccountSpend): SpendTotals {
  return account.weeklyCapUsd === null
    ? (limitUses(account).at(-1)?.spend ?? account)
    : account;
}

/** Whether the week of the caps says anything about the account. */
export function followsCapWeek(account: AccountSpend): boolean {
  return mainSpend(account) === account;
}
