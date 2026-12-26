import type {
  Account,
  AccountQuota,
  ModelFamily,
  PoolProvider,
} from "../contracts.js";

/** All that the hub knows about caps and token counts. */
export interface HubCaps {
  /**
   * The quota as routing and status must see it: restricted until the week
   * ends once the account reached its cap. Never store the result.
   */
  restrict(quota: AccountQuota, now: number, pinned: boolean): AccountQuota;
  cappedUntil(accountId: string, now: number): number | null;
  /**
   * Splits `serving` into groups that new conversations and failovers try in
   * turn, or null to keep the hub's own order.
   */
  tiers<T extends { account: Account; quota: AccountQuota }>(
    provider: PoolProvider,
    accounts: readonly Account[],
    serving: readonly T[],
    family: ModelFamily | null,
    now: number,
  ): T[][] | null;
  /** The same response, with its tokens counted as it streams through. */
  meter(account: Account, requestUrl: string, response: Response): Response;
}

/** A hub without caps, which behaves as upstream's. */
export const NO_CAPS: HubCaps = {
  restrict: (quota) => quota,
  cappedUntil: () => null,
  tiers: () => null,
  meter: (_account, _requestUrl, response) => response,
};
