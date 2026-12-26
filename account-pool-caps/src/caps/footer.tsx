import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders as useProviders,
  useBbNavigate,
  type ExperimentalSidebarFooterDisclosureProps,
} from "@get-bb/plugin-sdk/app";
import type { AccountSpend, SpendReport } from "./contract.js";
import {
  CapBar,
  formatTime,
  limitLabels,
  spendCaveat,
  spendLabel,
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
  const limits = limitLabels(account);
  return (
    <li className="space-y-1" title={spendCaveat(account) ?? undefined}>
      <div className="flex items-center gap-1.5 text-2xs">
        <ProviderIcon
          providerKind="agent"
          provider={
            providers.find(({ id }) => id === providerId) ?? { id: providerId }
          }
          fallback="Bot"
          className="size-3 shrink-0"
        />
        <span className="min-w-0 flex-1 truncate font-medium text-sidebar-foreground">
          {account.label}
        </span>
        <span className="shrink-0 tabular-nums text-subtle-foreground">
          {spendLabel(account)}
        </span>
      </div>
      <CapBar account={account} />
      {state === null && limits.length === 0 ? null : (
        <div className="flex gap-1.5 text-2xs text-subtle-foreground">
          {state === null ? null : <span>{state}</span>}
          <span className="ml-auto tabular-nums">{limits.join(" · ")}</span>
        </div>
      )}
    </li>
  );
}

export function AccountPoolFooter({
  dismiss,
}: ExperimentalSidebarFooterDisclosureProps) {
  const { report, error } = useSpendReport();
  const navigate = useBbNavigate();
  const accounts = report?.accounts.filter(({ enabled }) => enabled) ?? [];
  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-sidebar-border px-2.5 text-2xs">
        <span className="font-medium text-sidebar-foreground">
          Account Pooler
        </span>
        <button
          type="button"
          className="ml-auto rounded-sm text-subtle-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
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
          <>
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
              Estimated at API prices. The week ends{" "}
              {formatTime(report.weekEndsAt, report)}.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
