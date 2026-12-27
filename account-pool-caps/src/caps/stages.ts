import type { Account, AccountQuota, ModelFamily } from "../contracts.js";
import { isPastThreshold } from "../quota.js";
import type { Stage } from "./contract.js";

export const DEFAULT_CAP_PERCENT = 90;
export const DEFAULT_LIMIT_PERCENT = 75;

export interface Candidate {
  account: Pick<Account, "id">;
  quota: AccountQuota;
}

export interface Placement<T> {
  candidate: T;
  /** Index of the stage that chose it, or null when no stage had room. */
  stage: number | null;
}

/**
 * Capped accounts first, then the others, then the capped ones up to their
 * cap. Null without a cap, where the pooler's own account selection applies.
 */
export function defaultStages(
  accounts: readonly Pick<Account, "id" | "priority">[],
  isCapped: (accountId: string) => boolean,
): Stage[] | null {
  const ids = [...accounts]
    .sort((left, right) => left.priority - right.priority)
    .map(({ id }) => id);
  const capped = ids.filter(isCapped);
  if (capped.length === 0) return null;
  return [
    { accountIds: capped, untilPercent: DEFAULT_CAP_PERCENT },
    {
      accountIds: ids.filter((id) => !isCapped(id)),
      untilPercent: DEFAULT_LIMIT_PERCENT,
    },
    { accountIds: capped, untilPercent: null },
  ].filter(({ accountIds }) => accountIds.length > 0);
}

/**
 * The accounts that can serve, in the order in which a new conversation tries
 * them. Accounts that no stage has room for come last instead of being left
 * out: a request must not fail while an account can still serve it.
 */
export function placements<T extends Candidate>(
  stages: readonly Stage[],
  candidates: readonly T[],
  isBelowCapShare: (accountId: string, percent: number) => boolean,
  family: ModelFamily | null,
  now: number,
): Placement<T>[] {
  const listed = stages.flatMap(({ accountIds, untilPercent }, stage) =>
    accountIds.flatMap((id) => {
      const candidate = candidates.find(({ account }) => account.id === id);
      return candidate === undefined
        ? []
        : [{ candidate, stage, untilPercent }];
    }),
  );
  const hasRoom = ({ account, quota }: T, untilPercent: number | null) =>
    untilPercent === null ||
    (isBelowCapShare(account.id, untilPercent) &&
      !isPastThreshold(quota, family, untilPercent / 100, now));
  const chosen = listed.filter(({ candidate, untilPercent }) =>
    hasRoom(candidate, untilPercent),
  );
  const rest = new Set([
    ...listed.map(({ candidate }) => candidate),
    ...candidates,
  ]);
  return [
    ...chosen.map(({ candidate, stage }) => ({ candidate, stage })),
    ...[...rest].map((candidate) => ({ candidate, stage: null })),
  ];
}
