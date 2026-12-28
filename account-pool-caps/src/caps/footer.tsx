import { useState, type ReactNode } from "react";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders as useProviders,
  useBbNavigate,
  useRpc,
  type ExperimentalSidebarFooterDisclosureProps,
} from "@get-bb/plugin-sdk/app";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Icon } from "@/components/ui/icon";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { accountPoolRpcContract } from "../rpc.js";
import type { AccountSpend, SpendReport } from "./contract.js";
import {
  CapBar,
  capPercent,
  formatTime,
  formatUsd,
  limitUses,
  spendCaveat,
  spendLabel,
  UsageBar,
  useSpendReport,
} from "./spend-view.js";

function stateLabel(
  account: AccountSpend,
  { routing }: SpendReport,
): string | null {
  if (account.status === "error") return "Error";
  if (account.cappedUntil !== null) return "Weekly cap reached";
  if (account.status === "exhausted") return "Limit reached";
  if (account.status === "held") return "Rate limited";
  if (!account.active) return null;
  const next = routing.find(
    ({ provider }) => provider === account.provider,
  )?.next;
  return next === null || next === undefined || next.stage === null
    ? "Active"
    : `Active, stage ${next.stage + 1}`;
}

function UsageRow({
  name,
  percent,
  children,
}: {
  name: string;
  percent: number;
  children: ReactNode;
}) {
  return (
    <div className="grid h-4 grid-cols-[2rem_minmax(0,1fr)_2.25rem] items-center gap-x-2 text-2xs">
      <span className="text-subtle-foreground">{name}</span>
      {children}
      <span className="text-right tabular-nums text-sidebar-foreground">
        {percent}%
      </span>
    </div>
  );
}

function AccountRow({
  account,
  report,
}: {
  account: AccountSpend;
  report: SpendReport;
}) {
  const { providers } = useProviders();
  const providerId = account.provider === "claude" ? "claude-code" : "codex";
  const state = stateLabel(account, report);
  const cap = capPercent(account);
  const limits = limitUses(account);
  const caveat = spendCaveat(account);
  return (
    <li>
      <Tooltip>
        <TooltipTrigger asChild>
          <div
            tabIndex={0}
            className="space-y-0.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          >
            <div className="flex items-center gap-1.5 text-2xs">
              <ProviderIcon
                providerKind="agent"
                provider={
                  providers.find(({ id }) => id === providerId) ?? {
                    id: providerId,
                  }
                }
                fallback="Bot"
                className="size-3 shrink-0"
              />
              <span className="min-w-0 flex-1 truncate font-medium text-sidebar-foreground">
                {account.label}
              </span>
              {state === null ? null : (
                <span className="shrink-0 text-subtle-foreground">{state}</span>
              )}
            </div>
            {cap === null ? null : (
              <UsageRow name="Cap" percent={cap}>
                <CapBar account={account} />
              </UsageRow>
            )}
            {limits.map(({ window, percent }) => (
              <UsageRow key={window} name={window} percent={percent}>
                <UsageBar
                  label={`${account.label} ${window} limit`}
                  percent={percent}
                />
              </UsageRow>
            ))}
            {cap === null && limits.length === 0 ? (
              <p className="text-2xs text-subtle-foreground">
                No limits reported.
              </p>
            ) : null}
          </div>
        </TooltipTrigger>
        <TooltipContent side="right">
          <p className="tabular-nums">
            {cap === null
              ? `${formatUsd(account.spentUsd)} this week if paid through the API`
              : `${spendLabel(account)} this week`}
          </p>
          {caveat === null ? null : <p>{caveat}</p>}
        </TooltipContent>
      </Tooltip>
    </li>
  );
}

/** Reads the spend again at once, then asks the providers for their limits. */
function useRefresh(
  accounts: readonly AccountSpend[],
  reload: () => Promise<void>,
) {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    await reload();
    // An account in error is left alone: a check would spend its login again.
    const checks = accounts
      .filter(({ status }) => status !== "error")
      .map(({ accountId }) => rpc.call("account.refreshUsage", { accountId }));
    await Promise.allSettled(checks);
    await reload();
    setRefreshing(false);
  };
  return { refreshing, refresh };
}

export function AccountPoolFooter({
  dismiss,
}: ExperimentalSidebarFooterDisclosureProps) {
  const { report, error, refresh: reload } = useSpendReport();
  const navigate = useBbNavigate();
  const accounts = report?.accounts.filter(({ enabled }) => enabled) ?? [];
  const { refreshing, refresh } = useRefresh(accounts, reload);
  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-sidebar-border px-2.5 text-2xs">
        <span className="font-medium text-sidebar-foreground">
          Account Pooler
        </span>
        <button
          type="button"
          aria-label="Refresh cost and limits"
          title="Refresh cost and limits"
          disabled={refreshing}
          className="ml-auto flex size-6 items-center justify-center rounded-md text-subtle-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          onClick={() => void refresh()}
        >
          {refreshing ? (
            <ActivityMotion motion="spin" icon="Spinner" className="size-3.5" />
          ) : (
            <Icon name="RotateCcw" className="size-3.5" />
          )}
        </button>
        <button
          type="button"
          className="rounded-sm text-subtle-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          onClick={() => {
            dismiss();
            navigate.experimental_toSettings();
          }}
        >
          Settings
        </button>
      </div>
      <div className="min-h-0 space-y-2.5 overflow-y-auto p-2.5">
        {error === null ? null : (
          <p role="alert" className="text-2xs text-destructive-text">
            {error}
          </p>
        )}
        {report === null ? (
          error === null ? (
            <p className="text-2xs text-subtle-foreground">Loading…</p>
          ) : null
        ) : accounts.length === 0 ? (
          <p className="text-2xs text-subtle-foreground">
            No enabled accounts.
          </p>
        ) : (
          <TooltipProvider delayDuration={200}>
            <ul className="space-y-2.5">
              {accounts.map((account) => (
                <AccountRow
                  key={account.accountId}
                  account={account}
                  report={report}
                />
              ))}
            </ul>
            <p className="text-2xs text-subtle-foreground">
              Percent used. Hover for dollars, estimated at API prices. The week
              ends {formatTime(report.weekEndsAt, report)}.
            </p>
          </TooltipProvider>
        )}
      </div>
    </div>
  );
}
