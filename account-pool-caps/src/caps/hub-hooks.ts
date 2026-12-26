import type { Account, AccountQuota } from "../contracts.js";

/** All that the hub knows about caps and token counts. */
export interface HubCaps {
  /**
   * The quota as routing and status must see it: restricted until the week
   * ends once the account reached its cap. Never store the result.
   */
  restrict(quota: AccountQuota, now: number, pinned: boolean): AccountQuota;
  cappedUntil(accountId: string, now: number): number | null;
  /** The same response, with its tokens counted as it streams through. */
  meter(account: Account, requestUrl: string, response: Response): Response;
}

/** A hub without caps, which behaves as upstream's. */
export const NO_CAPS: HubCaps = {
  restrict: (quota) => quota,
  cappedUntil: () => null,
  meter: (_account, _requestUrl, response) => response,
};
