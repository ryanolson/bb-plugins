import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const holdReason = z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u);
const count = z.number().int().nonnegative();
const checkout = z.object({
  current: sha,
  latest: sha,
  ahead: count,
  behind: count,
  diverged: z.boolean(),
  dirty: z.boolean(),
  onMain: z.boolean(),
});
const targetCheck = z.object({
  checkedAt: count,
  editedTargets: count,
  pendingTargets: count,
  editedPaths: z.array(z.string()),
});
export const runRecord = z.object({ id: z.uuid(), target: sha, startedAt: count });
export const updateResult = runRecord.extend({
  outcome: z.enum(["passed", "failed", "noop"]),
  exitCode: count,
  finishedAt: count,
  tail: z.array(z.string().max(200)).max(6),
  canRetry: z.boolean().optional(),
  targets: targetCheck.optional(),
});
const hostStatus = z.object({
  ok: z.boolean(),
  checkout: checkout.nullable(),
  targets: targetCheck.nullable(),
  targetError: z.string().nullable(),
  reason: z.string().nullable(),
  running: runRecord.nullable(),
  lastUpdate: updateResult.nullable(),
});
const accepted = z.object({ ok: z.literal(true), id: z.uuid(), target: sha });
const refusal = z.object({ ok: z.literal(false), reason: z.string() });
export const updateReply = z.discriminatedUnion("ok", [accepted, refusal]);

export const STATUS_TIMEOUT_MS = 45_000;

export const hostContract = defineRpcContract({
  status: { input: z.object({ targets: z.boolean() }), output: hostStatus, experimental_retryable: true },
  update: { input: z.object({ target: sha, hold: holdReason.nullable() }), output: updateReply },
});

const machine = hostStatus.omit({ ok: true }).extend({
  hostId: z.string(),
  name: z.string(),
  checkedAt: count.nullable(),
  status: z.enum(["current", "behind", "pending", "held", "blocked", "updating"]),
  current: sha.nullable(),
  latest: sha.nullable(),
  needsUpdate: z.boolean(),
  action: z.object({ kind: z.literal("update"), label: z.literal("Update"), target: sha }).nullable(),
});

export const rpcContract = defineRpcContract({
  snapshot: { input: z.null(), output: z.array(machine) },
  refresh: { input: z.null(), output: z.array(machine) },
  poll: { input: z.null(), output: z.array(machine) },
  update: { input: z.object({ hostId: z.string().min(1), target: sha }), output: accepted },
});

export type Checkout = z.infer<typeof checkout>;
export type TargetCheck = z.infer<typeof targetCheck>;
export type HostStatus = z.infer<typeof hostStatus>;
export type Machine = z.infer<typeof machine>;
export type RunRecord = z.infer<typeof runRecord>;
export type UpdateResult = z.infer<typeof updateResult>;
export type UpdateReply = z.infer<typeof updateReply>;

export function blockedReason(checkout: Checkout, targets: TargetCheck | null): string | null {
  if (checkout.diverged) return "Source history has diverged from origin/main.";
  if (checkout.ahead > 0) return `Source is ahead of origin/main by ${checkout.ahead} commit(s).`;
  if (checkout.dirty) return "The source tree is dirty.";
  if (targets && targets.editedTargets > 0) return `Found ${targets.editedTargets} locally edited target(s).`;
  if (!checkout.onMain) return "The source must be on branch main.";
  return null;
}

export function needsUpdate(checkout: Checkout, targets: TargetCheck | null, lastUpdate: UpdateResult | null): boolean {
  if (checkout.behind > 0 || (checkout.behind === 0 && (targets?.pendingTargets ?? 0) > 0)) return true;
  return lastUpdate?.outcome === "failed" && lastUpdate.canRetry !== false
    && checkout.current === lastUpdate.target && checkout.latest === lastUpdate.target;
}
