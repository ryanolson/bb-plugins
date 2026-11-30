import type { Machine } from "./contract.ts";

export const CHANNEL = "dotfiles.changed";

export function statusLabel(row: Machine): string {
  if (row.status === "behind") return `Behind ${row.checkout?.behind}`;
  if (row.status === "pending") return row.targets?.pendingTargets ? `Pending ${row.targets.pendingTargets}` : "Update incomplete";
  if (row.status === "blocked") return `Blocked (${row.reason})`;
  if (row.status === "held") return `Held (${row.reason})`;
  if (row.status === "updating") return "Updating";
  return "Current";
}
