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

export function updatable(rows: readonly Machine[]): Machine[] {
  return rows.filter((row) => row.action !== null);
}

export interface UpdateAllResult {
  started: string[];
  failed: Array<{ name: string; message: string }>;
}

// Each machine gets the same server-side checks as its own Update button.
export async function updateAll(
  rows: readonly Machine[],
  start: (input: { hostId: string; target: string }) => Promise<unknown>,
): Promise<UpdateAllResult> {
  const targets = updatable(rows);
  const results = await Promise.allSettled(targets.map((row) => start({ hostId: row.hostId, target: row.action!.target })));
  const result: UpdateAllResult = { started: [], failed: [] };
  results.forEach((outcome, index) => {
    const { name } = targets[index];
    if (outcome.status === "fulfilled") result.started.push(name);
    else result.failed.push({ name, message: outcome.reason instanceof Error ? outcome.reason.message : `Could not update ${name}.` });
  });
  return result;
}
