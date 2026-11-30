// The two contracts of this plugin: the server's calls to its host entry,
// and the panel's calls to the server. Both are validated at the boundary,
// so a malformed value from either side is refused, never acted on.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** A cluster's profile name, or a kube context. A leading `-` is refused so it can never read as a flag. */
export const CLUSTER = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,252}$/, "not a cluster or kube context name");
/** A Kubernetes namespace name (RFC 1123 label). */
export const NAMESPACE = z.string().regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/, "not a namespace name");
/** A Kubernetes object UID. */
export const UID = z.string().regex(/^[0-9a-fA-F][0-9a-fA-F-]{7,63}$/, "not a namespace UID");
export const LEASE_ID = z.string().regex(/^lse_[a-z0-9]{8,32}$/, "not a lease id");
export const THREAD_ID = z.string().regex(/^thr_[a-z0-9]{4,64}$/, "not a bb thread id");
export const GPU_TYPE = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "not a GPU type");
/** A claim's request id, made by k8s-guard and kept in the thread's storage before the call. */
export const REQUEST_ID = z.string().regex(/^req_[a-z0-9]{8,64}$/, "not a request id");
/** A write attempt's id, made by k8s-guard before the write and stamped on the object it writes. */
export const ATTEMPT_ID = z.string().regex(/^att_[a-z0-9]{8,64}$/, "not an attempt id");
export const OUTCOME = z.enum(["committed", "failed", "superseded"]);
const RESOLUTION = z.object({ attempt: ATTEMPT_ID, outcome: OUTCOME }).strict();

export const NVCF_ID = z.string().regex(/^nvcf_[a-z0-9]{8,32}$/, "not an NVCF deployment id");
export const UUID = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "not a UUID");
export const NVCF_NAME = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, "not an NVCF name");
export const NVCF_ORG_TEAM = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "not an NGC org or team");
export const GITLAB_PROJECT = z.string().regex(/^[A-Za-z0-9._/%-]{1,200}$/, "not a GitLab project");
export const GIT_BRANCH = z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/, "not a branch name");
export const NVCF_STATES = ["pending", "active", "revoking", "releasing", "released", "torn-down"] as const;
export type NvcfState = (typeof NVCF_STATES)[number];
export const NVCF_CHARGED: readonly NvcfState[] = ["pending", "active", "revoking", "releasing"];
export const NVCF_RUN = z.object({ command: z.string().regex(/^(~\/[^\0]*|\/[^\0]*|[A-Za-z0-9._-]+)$/), serverUrl: z.string().url() }).strict();
export type NvcfRun = z.infer<typeof NVCF_RUN>;
export const NVCF_TARGET = {
  run: NVCF_RUN,
  org: NVCF_ORG_TEAM,
  team: NVCF_ORG_TEAM,
  functionId: UUID.nullable(),
  versionId: UUID.nullable(),
  mrIid: z.number().int().positive().nullable(),
  gitlabProject: GITLAB_PROJECT,
  branch: GIT_BRANCH.nullable(),
};
export const NVCF_INSPECT = z.object({
  function_id: UUID.nullable(),
  version_id: UUID.nullable(),
  name: z.string().nullable(),
  status: z.string().nullable(),
  deployment_status: z.string().nullable().optional(),
  active_instances: z.number().int().min(0),
  mr_iid: z.number().int().positive().nullable(),
  mr_state: z.string().nullable(),
  mr_draft: z.boolean().nullable().optional(),
});
export type NvcfInspect = z.infer<typeof NVCF_INSPECT>;
export const NVCF_DOWN_OK = z.object({
  ok: z.literal(true),
  complete: z.boolean(),
  status: z.string().nullable().optional(),
  mr_state: z.string().nullable().optional(),
}).strict();
export type NvcfDownOk = z.infer<typeof NVCF_DOWN_OK>;

/** How the host entry runs `k8s-guard`, from the plugin's settings. */
export const GUARD_RUN = z
  .object({
    /** The guard executable: a bare name looked up on PATH, an absolute path, or `~/...` on the host. */
    command: z.string().regex(/^(~\/[^\0]*|\/[^\0]*|[A-Za-z0-9._-]+)$/),
    /** `BB_SERVER_URL` for the bb CLI the guard runs; host entries get no `BB_*` variables. */
    serverUrl: z.string().url(),
    /** `KUBECONFIG` for the guard, or null to inherit. */
    kubeconfig: z.string().startsWith("/").nullable(),
  })
  .strict();
export type GuardRun = z.infer<typeof GUARD_RUN>;

/** Every guard call names the kube context (`--context`), never the profile name. */
const TARGET = { run: GUARD_RUN, context: CLUSTER, namespace: NAMESPACE };
const LEASE_TARGET = { ...TARGET, uid: UID, leaseId: LEASE_ID };

/** What `k8s-guard inspect` reports, per the guard contract. Extra fields are ignored. */
export const INSPECT = z.object({
  /** Checked as a UID: a malformed one must read as a failed lookup, never as a re-created namespace. */
  uid: UID,
  thread: z.string().nullable(),
  expires_at: z.string().nullable(),
  dgd_gpus: z.number().int().min(0),
  pod_gpus: z.number().int().min(0),
  gpu_type: z.string().nullable(),
  gpu_pods_left: z.number().int().min(0),
  /** The guard's own count: per DGD the larger of its spec and its live pods, plus GPU pods no DGD owns. */
  allocation: z.number().int().min(0).optional(),
  /** The lease the namespace's lease record names. */
  lease_id: z.string().nullable().optional(),
  /** The Namespace's dynamo.nvidia.com/developer and developer-agent-rbac labels: a claim checks both. */
  developer: z.string().nullable().optional(),
  agent_rbac: z.string().nullable().optional(),
  /** The Namespace's dynamo.nvidia.com/agent-lease-fence label: a claim needs "true" (enrolled in the fence policy). */
  lease_fence: z.string().nullable().optional(),
});
export type Inspect = z.infer<typeof INSPECT>;

/**
 * A fence probe's verdict: two server dry-run Pod creates, read only. The canary Pod goes to the
 * agent-lease-fence-canary policy and says which webhook answered (finegrained: that policy's own entry);
 * the mode Pod goes to agent-lease-fence and says whether it enforces. `scope` is the guard's reading of
 * both. A fence not armed carries `cause`, the guard's words for why. Extra fields are stripped; a verdict
 * outside these is no answer. A claimed teardown's `teardown_incomplete` carries this shape as `probe`.
 */
export const FENCE_VERDICT = z.object({
  canary: z.enum(["finegrained", "shared", "engine_unavailable", "disarmed", "probe_failed"]),
  mode: z.enum(["enforcing", "audit", "absent", "engine_unavailable", "probe_failed"]),
  scope: z.enum(["finegrained", "shared", "unknown"]),
  armed: z.boolean(),
  cause: z.string().max(2000).optional(),
  canary_text: z.string().max(2000),
  mode_text: z.string().max(2000),
});
export type FenceVerdict = z.infer<typeof FENCE_VERDICT>;

/** What `k8s-guard fence probe` reports: the verdict, the namespace, which entry answered the mode Pod, and its enrollment label. */
export const FENCE_PROBE = FENCE_VERDICT.extend({
  namespace: z.string(),
  mode_entry: z.enum(["finegrained", "shared"]).nullable().optional(),
  lease_fence: z.string().nullable(),
});
export type FenceProbe = z.infer<typeof FENCE_PROBE>;

/** The gate ConfigMap's state as a claimed teardown read it back after writing `closing`. */
export const FENCE_READ = z.object({ lease_id: z.string(), seq: z.number().int(), state: z.string() }).strip();
/** A claimed teardown's fence report; each field is checked on its own, and a malformed one is dropped. */
export const FENCE_REPORT = {
  fence: FENCE_READ,
  drain_monotonic_seconds: z.number().finite().min(0),
  /** The longest span from one fence probe's start to the next probe's end, from before the close through the final probe. */
  max_probe_gap_seconds: z.number().finite().min(0),
  armed: z.enum(["continuous", "retired", "trial"]),
  lease_fence: z.string().nullable(),
};

/** The GPUs a namespace holds: the largest of the guard's allocation, the DGD specs and the pods. */
export function allocationOf(ns: Inspect): number {
  return Math.max(ns.dgd_gpus, ns.pod_gpus, ns.allocation ?? 0);
}

/**
 * The cluster profiles (schema 1), as `k8s-check --list` prints them. Only
 * the keys the plugin reads are checked; the reader owns the rest.
 */
export const PROFILES = z.object({
  schema_version: z.literal(1),
  /** The bot: its developer label, and the one pre-made namespace a claim may name, if any. */
  // Lenient: a bot section the plugin cannot read names no pre-made namespace, and refuses only claims.
  bot: z.object({ developer: z.string().optional(), premade_namespace: NAMESPACE.optional() }).optional().catch(undefined),
  clusters: z.record(
    CLUSTER,
    z.object({
      context: CLUSTER,
      allowed: z.enum(["first-choice", "qa-idle", "never"]),
      bot_can_write: z.boolean().optional(),
      gpu_type: z.string().optional(),
      gpus_per_node: z.number().int().positive().optional(),
    }),
  ),
});
export type Profiles = z.infer<typeof PROFILES>;

/** A guard failure keeps its code, so `not_found` is never mistaken for a lookup that failed. */
const FAILURE = z.object({ ok: z.literal(false), code: z.string(), error: z.string() }).strict();
export type GuardFailure = z.infer<typeof FAILURE>;

export const hostContract = defineRpcContract({
  /** Heartbeat: the guard is on PATH and the bb CLI reaches this plugin. */
  probe: {
    input: z.object({ run: GUARD_RUN }).strict(),
    output: z.object({ ok: z.boolean(), detail: z.string() }).strict(),
    experimental_retryable: true,
  },
  /** The host's cluster profiles, read with `k8s-check --list`. */
  profiles: {
    input: z.object({ command: z.string().regex(/^(~\/|\/)[^\0]*$|^[A-Za-z0-9._-]+$/) }).strict(),
    output: z.union([z.object({ ok: z.literal(true), value: PROFILES }).strict(), FAILURE]),
    experimental_retryable: true,
  },
  inspect: {
    input: z.object(TARGET).strict(),
    output: z.union([z.object({ ok: z.literal(true), value: INSPECT }).strict(), FAILURE]),
    experimental_retryable: true,
  },
  expire: {
    input: z.object(LEASE_TARGET).strict(),
    output: z.union([z.object({ ok: z.literal(true) }).strict(), FAILURE]),
  },
  /**
   * A down that works has started the deletion; GPU pods may still be terminating. In a claimed
   * namespace it reports `complete` only when nothing of the lease is left, with the attempts it
   * resolved; `teardown_incomplete` carries the resolutions it could make.
   */
  down: {
    /** `fenceRetired`: the proof URL of a retired fence (exit 2), recorded by a person with `lease fence-retired`. */
    input: z.object({ ...LEASE_TARGET, fenceRetired: z.string().url().optional() }).strict(),
    output: z.union([
      z
        .object({
          ok: z.literal(true),
          terminating: z.boolean().optional(),
          gpu_pods_left: z.number().int().min(0).optional(),
          complete: z.boolean().optional(),
          resolutions: z.array(RESOLUTION).optional(),
          fence: FENCE_REPORT.fence.optional(),
          drain_monotonic_seconds: FENCE_REPORT.drain_monotonic_seconds.optional(),
          max_probe_gap_seconds: FENCE_REPORT.max_probe_gap_seconds.optional(),
          armed: FENCE_REPORT.armed.optional(),
          lease_fence: FENCE_REPORT.lease_fence.optional(),
        })
        .strict(),
      FAILURE.extend({ resolutions: z.array(RESOLUTION).optional(), fence_disarmed: z.literal(true).optional(), probe: FENCE_VERDICT.optional() }).strict(),
    ]),
  },
  /** `k8s-guard fence probe`: whether the fence policy is armed in the namespace. Read only. */
  "probe-fence": {
    input: z.object(TARGET).strict(),
    output: z.union([z.object({ ok: z.literal(true), value: FENCE_PROBE }).strict(), FAILURE]),
    experimental_retryable: true,
  },
  "nvcf-inspect": {
    input: z.object(NVCF_TARGET).strict(),
    output: z.union([z.object({ ok: z.literal(true), value: NVCF_INSPECT }).strict(), FAILURE]),
    experimental_retryable: true,
  },
  "nvcf-down": {
    input: z.object(NVCF_TARGET).strict(),
    output: z.union([NVCF_DOWN_OK, FAILURE]),
  },
  extend: {
    input: z.object(LEASE_TARGET).strict(),
    output: z.union([z.object({ ok: z.literal(true) }).strict(), FAILURE]),
  },
});
export type HostMethod = keyof typeof hostContract;

export type HostTimeouts = Record<HostMethod, number>;
/** How long each guard run may take on the host. `down` runs the runbook's teardown section, then deletes. */
/** `down` covers a claimed teardown's 120 s drain, its probes and its deletes. */
export const HOST_TIMEOUTS: HostTimeouts = { profiles: 20_000, probe: 20_000, inspect: 60_000, expire: 120_000, extend: 60_000, down: 600_000, "probe-fence": 30_000, "nvcf-inspect": 30_000, "nvcf-down": 120_000 };
/** The server waits this much longer than the host, so the host's own timeout reports first. */
export const HOST_CALL_MARGIN_MS = 15_000;
export type WriteMethod = "expire" | "down" | "extend";

export const STATES = ["active", "revoking", "releasing", "released", "torn-down"] as const;
export type LeaseState = (typeof STATES)[number];
/** States that still hold GPUs against the limit. */
export const CHARGED: readonly LeaseState[] = ["active", "revoking", "releasing"];

const LEASE_VIEW = z.object({
  id: z.string(),
  thread: z.string(),
  cluster: z.string(),
  namespace: z.string(),
  gpuType: z.string(),
  gpus: z.number(),
  multiNode: z.boolean(),
  state: z.enum(STATES),
  reason: z.string().nullable(),
  createdAt: z.number(),
  expiresAt: z.number(),
  graceDeadline: z.number().nullable(),
  renewals: z.number(),
  extensions: z.array(z.object({ at: z.number(), minutes: z.number(), source: z.string() })),
  lastError: z.string().nullable(),
  /** Why Extend is not offered, or null when it is. */
  extendBlocked: z.string().nullable(),
});
export type LeaseView = z.infer<typeof LEASE_VIEW>;

const NVCF_DEPLOYMENT_VIEW = z.object({
  id: z.string(),
  thread: z.string(),
  cluster: z.string(),
  org: z.string(),
  team: z.string(),
  name: z.string(),
  functionId: z.string().nullable(),
  versionId: z.string().nullable(),
  mrIid: z.number().nullable(),
  mrUrl: z.string().nullable(),
  branch: z.string().nullable(),
  gpuType: z.string(),
  gpus: z.number(),
  state: z.enum(NVCF_STATES),
  reason: z.string().nullable(),
  nvcfStatus: z.string().nullable(),
  mrState: z.string().nullable(),
  createdAt: z.number(),
  expiresAt: z.number(),
  renewals: z.number(),
  extensions: z.array(z.object({ at: z.number(), minutes: z.number(), source: z.string() })),
  lastError: z.string().nullable(),
  extendBlocked: z.string().nullable(),
});
export type NvcfDeploymentView = z.infer<typeof NVCF_DEPLOYMENT_VIEW>;

const FLAG_VIEW = z.object({ id: z.number(), leaseId: z.string().nullable(), at: z.number(), kind: z.string(), detail: z.string() });
export type FlagView = z.infer<typeof FLAG_VIEW>;

export const rpcContract = defineRpcContract({
  snapshot: {
    input: z.null(),
    output: z.object({
      now: z.number(),
      leases: z.array(LEASE_VIEW),
      nvcfDeployments: z.array(NVCF_DEPLOYMENT_VIEW),
      flags: z.array(FLAG_VIEW),
      hosts: z.array(z.object({ hostId: z.string(), at: z.number().nullable(), ok: z.boolean(), detail: z.string() })),
      capacity: z.array(z.object({ gpuType: z.string(), limit: z.number(), used: z.number() })),
      maxExtendHours: z.number(),
    }),
  },
  extend: {
    input: z.object({ leaseId: LEASE_ID, minutes: z.number().positive().finite() }).strict(),
    output: z.object({ expiresAt: z.number(), synced: z.boolean() }),
  },
  extendNvcf: {
    input: z.object({ deploymentId: NVCF_ID, minutes: z.number().positive().finite() }).strict(),
    output: z.object({ expiresAt: z.number() }),
  },
  releaseNvcf: {
    input: z.object({ deploymentId: NVCF_ID }).strict(),
    output: z.object({ state: z.enum(NVCF_STATES) }),
  },
});
export type Snapshot = z.infer<(typeof rpcContract)["snapshot"]["output"]>;

export { CHANNEL } from "./panel.ts";
