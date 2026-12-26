import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import {
  CAPS_CHANGED,
  spendReportMethod,
  type AccountSpend,
  type SpendReport,
} from "./contract.js";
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

/** A time of this week, in the time zone of the caps. */
export function formatTime(time: number, report: SpendReport): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZone: report.policy.timeZone,
    timeZoneName: "short",
  }).format(time);
}

export function spendLabel(account: AccountSpend): string {
  const spent = formatUsd(account.spentUsd);
  return account.effectiveCapUsd === null
    ? spent
    : `${spent} of ${formatUsd(account.effectiveCapUsd)}`;
}

const MINUTES_PER_DAY = 1_440;

function limitLabel({
  windowMinutes,
  utilization,
}: AccountSpend["limits"][number]): string | null {
  if (utilization === null || windowMinutes === null) return null;
  const window =
    windowMinutes % MINUTES_PER_DAY === 0
      ? `${windowMinutes / MINUTES_PER_DAY}d`
      : `${Math.round(windowMinutes / 60)}h`;
  return `${window} ${Math.round(utilization * 100)}%`;
}

/** How full the account is by each measure that a stage looks at. */
export function usageLabels(account: AccountSpend): string[] {
  const { weeklyCapUsd: cap, spentUsd } = account;
  return [
    ...(cap === null ? [] : [`${Math.round((spentUsd / cap) * 100)}% of cap`]),
    ...limitLabels(account),
  ];
}

export function limitLabels(account: AccountSpend): string[] {
  return account.limits.map(limitLabel).filter((item) => item !== null);
}

/** Why the number can be off, or null when every request was fully counted. */
export function spendCaveat(account: AccountSpend): string | null {
  const parts = [
    account.incompleteRequests > 0
      ? `${account.incompleteRequests} of ${account.requests} requests ended before their final usage`
      : null,
    account.unpricedModels.length > 0
      ? `highest price used for ${account.unpricedModels.join(", ")}`
      : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join("; ");
}

export function CapBar({
  account,
  className,
}: {
  account: AccountSpend;
  className?: string;
}) {
  const { spentUsd, effectiveCapUsd: cap } = account;
  if (cap === null) return null;
  const percent = Math.min(100, (spentUsd / cap) * 100);
  return (
    <div
      role="progressbar"
      aria-label={`${account.label} weekly cap`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(percent)}
      className={cn("h-1 overflow-hidden rounded-full bg-border", className)}
    >
      <div
        className={cn(
          "h-full rounded-full",
          account.cappedUntil !== null
            ? "bg-destructive"
            : percent >= 80
              ? "bg-warning"
              : "bg-primary",
        )}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}
