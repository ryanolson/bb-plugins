import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import {
  CAPS_CHANGED,
  spendReportMethod,
  type AccountSpend,
  type SpendReport,
} from "./contract.js";
import { followsCapWeek, limitUses, mainSpend } from "./limits.js";
import type { spendRpcContract } from "./rpc.js";

/** Spend changes with every response, which publishes nothing on its own. */
const REFRESH_INTERVAL_MS = 30_000;

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useSpendReport(): {
  report: SpendReport | null;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const rpc = useRpc<typeof spendRpcContract>();
  const [report, setReport] = useState<SpendReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await rpc.call(spendReportMethod, null);
      if (request !== latest.current) return;
      setReport(next);
      setError(null);
    } catch (loadError) {
      if (request === latest.current) setError(errorText(loadError));
    }
  }, [rpc]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      latest.current += 1;
    };
  }, [refresh]);
  useRealtime(CAPS_CHANGED, () => void refresh());
  return { report, error, refresh };
}

export function formatUsd(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(value);
}

/** In the time zone of the caps, which the text names. */
export function formatTime(time: number, report: SpendReport): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: report.policy.timeZone,
    timeZoneName: "short",
  }).format(time);
}

/** The time left, such as `3d 13h`, `4h 59m` or `12m`. */
export function formatTimeLeft(until: number): string {
  const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60_000));
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/** The cap and each limit window, with its own dollars and its own reset. */
export function spendLines(
  account: AccountSpend,
  report: SpendReport,
): string[] {
  const resets = (at: number) => `resets ${formatTime(at, report)}`;
  const { effectiveCapUsd: cap } = account;
  const spent = formatUsd(account.spentUsd);
  const week =
    cap === null
      ? `${spent} if paid through the API, since ${formatTime(report.weekStartsAt, report)}`
      : `Cap: ${spent} of ${formatUsd(cap)}, ${resets(report.weekEndsAt)}`;
  return [
    ...(followsCapWeek(account) ? [week] : []),
    ...limitUses(account).map(({ window, percent, resetAt, spend }) =>
      [
        `${window} limit: ${percent}% used`,
        ...(spend === null
          ? []
          : [`${formatUsd(spend.spentUsd)} if paid through the API`]),
        ...(resetAt === null ? [] : [resets(resetAt)]),
      ].join(", "),
    ),
  ];
}

/** How full the account is by each measure that a stage looks at. */
export function usageLabels(account: AccountSpend): string[] {
  const { weeklyCapUsd: cap, spentUsd } = account;
  return [
    ...(cap === null ? [] : [`${Math.round((spentUsd / cap) * 100)}% of cap`]),
    ...limitUses(account).map(({ window, percent, resetAt }) =>
      resetAt === null
        ? `${window} ${percent}%`
        : `${window} ${percent}% (resets in ${formatTimeLeft(resetAt)})`,
    ),
  ];
}

/** Why the number can be off, or null when every request was fully counted. */
export function spendCaveat(account: AccountSpend): string | null {
  const { incompleteRequests, requests, unpricedModels } = mainSpend(account);
  const parts = [
    incompleteRequests > 0
      ? `${incompleteRequests} of ${requests} requests ended before their final usage`
      : null,
    unpricedModels.length > 0
      ? `highest price used for ${unpricedModels.join(", ")}`
      : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join("; ");
}

/** How much of the cap and this week's bumps is spent, or null without a cap. */
export function capPercent({
  spentUsd,
  effectiveCapUsd: cap,
}: AccountSpend): number | null {
  return cap === null ? null : Math.round((spentUsd / cap) * 100);
}

export function UsageBar({
  label,
  percent,
  full = percent >= 100,
  className,
}: {
  label: string;
  percent: number;
  full?: boolean;
  className?: string;
}) {
  const shown = Math.min(100, percent);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={shown}
      className={cn("h-1 overflow-hidden rounded-full bg-border", className)}
    >
      <div
        className={cn(
          "h-full rounded-full",
          full ? "bg-destructive" : percent >= 80 ? "bg-warning" : "bg-primary",
        )}
        style={{ width: `${shown}%` }}
      />
    </div>
  );
}

export function CapBar({
  account,
  className,
}: {
  account: AccountSpend;
  className?: string;
}) {
  const percent = capPercent(account);
  return percent === null ? null : (
    <UsageBar
      label={`${account.label} weekly cap`}
      percent={percent}
      full={account.cappedUntil !== null}
      className={className}
    />
  );
}
