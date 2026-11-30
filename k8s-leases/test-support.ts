// Fixtures for the server tests: a fake cluster, a fake `k8s-guard` that
// follows the guard contract (lease commands in, inspect/expire/down/extend
// and the fence probe out), and the guard rules the plugin relies on, fake bb
// threads, and the plugin on bb's fake host.
//
// The fake guard decides its authority the way the real one must: it asks
// the plugin with `bb k8s lease show`, through the plugin's own CLI, and
// falls back to the namespace's `expires-at` only when bb is unreachable.
import assert from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createK8sLeasesPlugin, type K8sLeasesOptions } from "./server.ts";
import { hostContract, type FenceProbe, type Inspect } from "./lib/contract.ts";

export const T0 = Date.parse("2026-11-05T10:00:00Z");
export const MIN = 60_000;
export const HOUR = 60 * MIN;

export const THREAD_A = "thr_aaaa1111";
export const THREAD_B = "thr_bbbb2222";
export const HOST_ONE = "host_one";
export const HOST_TWO = "host_two";

/** Made-up clusters; real names never enter the repo. */
export const CLUSTER_A = "test-cluster-a";
export const CLUSTER_B = "test-cluster-b";
export const UNAPPROVED = "test-cluster-new";

export const BASE_SETTINGS = {
  clusters: JSON.stringify({
    [CLUSTER_A]: { gpusPerNode: { gb300: 4, h100: 8 } },
    [CLUSTER_B]: { gpusPerNode: { gb300: 4 } },
    [UNAPPROVED]: { gpusPerNode: { gb300: 4 } },
  }),
  firstRunApprovals: JSON.stringify({ [CLUSTER_A]: "approved in test", [CLUSTER_B]: "approved in test" }),
  hosts: JSON.stringify([HOST_ONE, HOST_TWO]),
};

export class Clock {
  t = T0;
  now = () => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

interface Pod {
  dgd: string;
  gpus: number;
  terminating: boolean;
  /** The pod template's wcep.agent/lease label, or null. */
  lease?: string | null;
}

/** The bot's developer, and the pre-made namespace's labels, as the cluster profiles name them. Made up. */
export const DEVELOPER = "alice";
export const PREMADE = "dyntest-alice-agent";
/** The Namespace label ops set to enroll the pre-made namespace in the fence policy. */
export const FENCE_LABEL = "dynamo.nvidia.com/agent-lease-fence";

/** The cluster profiles a claim needs: the bot, its pre-made namespace, and one writable cluster. */
export const CLAIM_PROFILES = {
  schema_version: 1,
  bot: { user: "bot-example", kubeconfig: "/home/test/kubeconfig.yaml", developer: DEVELOPER, namespace_prefix: "dyntest-alice-", premade_namespace: PREMADE },
  clusters: {
    [CLUSTER_A]: { context: CLUSTER_A, allowed: "first-choice", source: ["test"], bot_can_write: true, gpu_type: "gb300", gpus_per_node: 4 },
  },
};

/**
 * A fence verdict as `k8s-guard fence probe` derives it: scope and armed follow from the canary and the
 * mode, and a fence not armed carries its cause. `cause: null` models a guard that gives none.
 */
export type Verdict = Pick<FenceProbe, "canary" | "mode" | "scope" | "armed" | "mode_entry" | "cause">;
export function verdict(canary: FenceProbe["canary"], mode: FenceProbe["mode"], cause?: string | null): Verdict {
  const scope = canary === "finegrained" || canary === "engine_unavailable" ? "finegrained" : canary === "shared" ? "shared" : "unknown";
  const armed = (canary === "finegrained" || canary === "engine_unavailable") && (mode === "enforcing" || mode === "engine_unavailable");
  const modeEntry = mode === "enforcing" || mode === "audit" ? (scope === "shared" ? "shared" : "finegrained") : null;
  const given = cause === null ? {} : armed && cause === undefined ? {} : { cause: cause ?? `fake cause: canary ${canary}, mode ${mode}` };
  return { canary, mode, scope, armed, mode_entry: modeEntry, ...given };
}
/** The guard's cause when no fence webhook answers, as after the admission controller is scaled to 0. */
export const SCALED_TO_ZERO =
  "no fence webhook answered: the policies or the namespace label are gone, or Kyverno has no webhook entries (it deletes them all when its admission controller is scaled to 0 replicas, and empties them after a restart more than 100 s away)";
export const ARMED = verdict("finegrained", "enforcing");
export const AUDIT = verdict("finegrained", "audit");
export const DISARMED = verdict("disarmed", "absent", SCALED_TO_ZERO);
export const SHARED = verdict("shared", "enforcing");
export const ENGINE_DOWN = verdict("engine_unavailable", "engine_unavailable");
/** A guard that predates `fence probe`: the call fails as a host fault. */
export type ProbeAnswer = Verdict | "fail";

/** A write the guard sent whose outcome nobody knows yet: it lands (or not) when a test says. */
interface Pending {
  attempt: string;
  dgd: string;
  gpus: number;
  lease: string;
}

export interface FakeNamespace {
  cluster: string;
  name: string;
  uid: string;
  thread: string | null;
  expiresAt: string | null;
  gpuType: string;
  dgds: Map<string, number>;
  pods: Pod[];
  deleting: boolean;
  /** The lease record's resourceVersion: every write to expires-at bumps it. */
  recordRv: number;
  /** Namespace labels; a pre-made namespace carries the developer and agent-RBAC labels. */
  labels: Record<string, string>;
  /** The profile's pre-made namespace: never deleted, never written as a Namespace. */
  premade: boolean;
  /** Each DGD's wcep.agent/lease label, and the attempt stamp of the write that made it. */
  dgdLease: Map<string, string | null>;
  stamps: Map<string, string>;
  pending: Pending[];
  /** Requests that would change the Namespace object itself. Must stay 0 for a pre-made namespace. */
  namespaceWrites: number;
}

let uidCounter = 0;
export function newUid(): string {
  uidCounter += 1;
  return `00000000-0000-4000-8000-${String(uidCounter).padStart(12, "0")}`;
}

/** A cluster: namespaces with DGDs (GPUs by spec) and pods (GPUs held). */
export class FakeCluster {
  readonly namespaces = new Map<string, FakeNamespace>();

  key(cluster: string, name: string): string {
    return `${cluster}/${name}`;
  }

  create(cluster: string, name: string, thread: string | null, opts: { gpuType?: string; expiresAt?: string } = {}): FakeNamespace {
    assert.ok(!this.namespaces.has(this.key(cluster, name)), `namespace ${name} exists`);
    const ns: FakeNamespace = {
      cluster,
      name,
      uid: newUid(),
      thread,
      expiresAt: opts.expiresAt ?? null,
      gpuType: opts.gpuType ?? "gb300",
      dgds: new Map(),
      pods: [],
      deleting: false,
      recordRv: 1,
      labels: {},
      premade: false,
      dgdLease: new Map(),
      stamps: new Map(),
      pending: [],
      namespaceWrites: 0,
    };
    this.namespaces.set(this.key(cluster, name), ns);
    return ns;
  }

  /** The namespace ops made for the bot: both labels, no thread label, no expiry. */
  premade(
    cluster: string,
    name = PREMADE,
    labels: Record<string, string> = { "dynamo.nvidia.com/developer": DEVELOPER, "dynamo.nvidia.com/developer-agent-rbac": "true", [FENCE_LABEL]: "true" },
  ): FakeNamespace {
    const ns = this.create(cluster, name, null);
    ns.labels = { ...labels };
    ns.premade = true;
    return ns;
  }

  /** A leased write lands, stamped with its attempt; its pods start with the lease label. */
  landLeased(ns: FakeNamespace, dgd: string, gpus: number, lease: string, attempt: string): void {
    ns.dgds.set(dgd, gpus);
    ns.dgdLease.set(dgd, lease);
    ns.stamps.set(dgd, attempt);
    if (gpus > 0) ns.pods.push({ dgd, gpus, terminating: false, lease });
  }

  /** A paused write reaches storage now. */
  landPending(ns: FakeNamespace, attempt: string): void {
    const at = ns.pending.findIndex((p) => p.attempt === attempt);
    assert.ok(at >= 0, `no pending write ${attempt}`);
    const [write] = ns.pending.splice(at, 1);
    this.landLeased(ns, write!.dgd, write!.gpus, write!.lease, write!.attempt);
  }

  get(cluster: string, name: string): FakeNamespace | undefined {
    return this.namespaces.get(this.key(cluster, name));
  }

  /** A DGD's spec lands: its GPUs count at once, and its pods start. */
  setDgd(ns: FakeNamespace, dgd: string, gpus: number): void {
    ns.dgds.set(dgd, gpus);
    for (const pod of ns.pods) if (pod.dgd === dgd && !pod.terminating) pod.terminating = true;
    if (gpus > 0) ns.pods.push({ dgd, gpus, terminating: false });
  }

  /** Every DGD to 0 replicas; running pods start terminating. */
  scaleToZero(ns: FakeNamespace): void {
    for (const name of ns.dgds.keys()) ns.dgds.set(name, 0);
    for (const pod of ns.pods) pod.terminating = true;
  }

  /** Delete: the namespace terminates, and goes once its pods are gone. */
  delete(ns: FakeNamespace): void {
    ns.deleting = true;
    ns.dgds.clear();
    for (const pod of ns.pods) pod.terminating = true;
  }

  /** Terminating pods finish; deleted namespaces with no pods go. */
  settle(): void {
    for (const [key, ns] of this.namespaces) {
      ns.pods = ns.pods.filter((pod) => !pod.terminating);
      if (ns.deleting && ns.pods.length === 0) this.namespaces.delete(key);
    }
  }

  /**
   * k8s-guard extend's write, as merged (STRGT-897): a replace that carries
   * the resourceVersion it read, so a late write after a newer one conflicts;
   * and it never moves expires-at earlier.
   */
  replaceExpiry(ns: FakeNamespace, value: string, readRv: number): "written" | "unchanged" | "conflict" {
    if (readRv !== ns.recordRv) return "conflict";
    if (ns.expiresAt !== null && Date.parse(ns.expiresAt) >= Date.parse(value)) return "unchanged";
    ns.expiresAt = value;
    ns.recordRv += 1;
    return "written";
  }

  inspect(ns: FakeNamespace): Inspect {
    const dgd = [...ns.dgds.values()].reduce((a, b) => a + b, 0);
    const pods = ns.pods.reduce((a, pod) => a + pod.gpus, 0);
    return {
      uid: ns.uid,
      thread: ns.thread,
      expires_at: ns.expiresAt,
      dgd_gpus: dgd,
      pod_gpus: pods,
      gpu_type: dgd + pods > 0 ? ns.gpuType : null,
      gpu_pods_left: ns.pods.length,
      developer: ns.labels["dynamo.nvidia.com/developer"] ?? null,
      agent_rbac: ns.labels["dynamo.nvidia.com/developer-agent-rbac"] ?? null,
      lease_fence: ns.labels[FENCE_LABEL] ?? null,
    };
  }

  allocation(ns: FakeNamespace): number {
    const view = this.inspect(ns);
    return Math.max(view.dgd_gpus, view.pod_gpus);
  }
}

export interface GuardCall {
  hostId: string;
  method: string;
  cluster: string;
  namespace: string;
  uid?: string;
  leaseId?: string;
  fenceRetired?: string;
  outcome: string;
}

type Cli = (argv: string[], threadId?: string) => Promise<{ code: number; json: any }>;

/**
 * The guard. `handle` serves the host entry's contract for the plugin;
 * `apply` and `ownerDown` are the agent side, run from a thread.
 */
export class FakeGuard {
  readonly calls: GuardCall[] = [];
  readonly downHosts = new Set<string>();
  /** What `k8s-check --list` prints on the hosts; null: the hosts cannot read profiles. */
  profiles: unknown = null;
  /** bb unreachable from the guard: authority falls back to the namespace's `expires-at`. */
  bbOffline = false;
  /** The next `down` deletes, then its response is lost. */
  loseNextDownResponse = false;
  /** Every `down` fails before deleting. */
  failDown = false;
  /** `fence probe`'s answer for a namespace (by cluster key); namespaces not named get `probeDefault`. */
  readonly probes = new Map<string, ProbeAnswer>();
  probeDefault: ProbeAnswer = "fail";
  /** Fields that replace the fence report of a claimed `down` that completes: a wrong seq, a short drain. */
  downReport: Record<string, unknown> = {};
  /** Fake NVCF function state by `function:version`; behavior is complete, draining, forbidden, or error. */
  readonly nvcf = new Map<string, { status: string; mrState: string | null; behavior: "complete" | "draining" | "forbidden" | "error" }>();
  readonly nvcfCalls: Array<{ hostId: string; method: string; input: any }> = [];
  cli: Cli = async () => {
    throw new Error("cli not wired");
  };

  readonly cluster: FakeCluster;
  readonly clock: Clock;
  constructor(cluster: FakeCluster, clock: Clock) {
    this.cluster = cluster;
    this.clock = clock;
  }

  private async authority(method: string, input: { context: string; uid: string; leaseId: string }, ns: FakeNamespace): Promise<string | null> {
    if (ns.uid !== input.uid) return "uid_mismatch";
    if (this.bbOffline) {
      if (method === "extend") return "offline";
      const expires = ns.expiresAt === null ? Number.NaN : Date.parse(ns.expiresAt);
      return Number.isFinite(expires) && expires <= this.clock.now() ? null : "not_expired";
    }
    const shown = await this.cli(["lease", "show", input.leaseId]);
    if (shown.code !== 0) return "lease_unknown";
    const lease = shown.json;
    if (lease.context !== input.context || lease.uid !== input.uid || lease.namespace !== ns.name) return "lease_mismatch";
    if (method === "extend") return lease.state === "active" ? null : "lease_not_active";
    return lease.state === "revoking" || lease.state === "releasing" ? null : "lease_active";
  }

  /** Set `fence probe`'s answer for one namespace. */
  setProbe(ns: FakeNamespace, answer: ProbeAnswer): void {
    this.probes.set(this.cluster.key(ns.cluster, ns.name), answer);
  }

  probeOf(ns: FakeNamespace): ProbeAnswer {
    return this.probes.get(this.cluster.key(ns.cluster, ns.name)) ?? this.probeDefault;
  }

  /** The probe's stdout, as the guard prints it. */
  probeValue(ns: FakeNamespace, answer: Verdict): FenceProbe {
    return {
      namespace: ns.name,
      ...answer,
      lease_fence: ns.labels[FENCE_LABEL] ?? null,
      canary_text: `canary: ${answer.canary} (server text)`,
      mode_text: `mode: ${answer.mode} (server text)`,
    };
  }

  async handle(method: string, input: any, hostId: string): Promise<unknown> {
    if (this.downHosts.has(hostId)) throw new Error(`host ${hostId} is unreachable`);
    if (method === "probe") return { ok: true, detail: "ok" };
    if (method === "profiles") {
      return this.profiles === null ? { ok: false, code: "profiles_missing", error: "no profiles file" } : { ok: true, value: this.profiles };
    }
    if (method === "nvcf-inspect" || method === "nvcf-down") {
      this.nvcfCalls.push({ hostId, method, input: structuredClone(input) });
      const key = `${input.functionId}:${input.versionId}`;
      const state = this.nvcf.get(key) ?? { status: "ACTIVE", mrState: input.mrIid === null ? null : "opened", behavior: "complete" as const };
      if (method === "nvcf-inspect") {
        return {
          ok: true,
          value: {
            function_id: input.functionId,
            version_id: input.versionId,
            name: "qa-fake",
            status: state.status,
            deployment_status: state.status,
            active_instances: state.status === "ACTIVE" ? 1 : 0,
            mr_iid: input.mrIid,
            mr_state: state.mrState,
            mr_draft: state.mrState === "opened",
          },
        };
      }
      if (state.status === "INACTIVE" || state.status === "NOT_FOUND") {
        if (state.mrState !== null) state.mrState = "closed";
        return { ok: true, complete: true, status: state.status, mr_state: state.mrState };
      }
      if (state.behavior === "forbidden") return { ok: false, code: "undeploy_forbidden", error: "NGC returned 403" };
      if (state.behavior === "error") return { ok: false, code: "api_error", error: "NVCF failed" };
      if (state.behavior === "draining") return { ok: true, complete: false, status: state.status, mr_state: state.mrState };
      state.status = "INACTIVE";
      if (state.mrState !== null) state.mrState = "closed";
      return { ok: true, complete: true, status: state.status, mr_state: state.mrState };
    }
    const ns = this.cluster.get(input.context, input.namespace);
    const record = (outcome: string) =>
      this.calls.push({ hostId, method, cluster: input.context, namespace: input.namespace, uid: input.uid, leaseId: input.leaseId, ...(input.fenceRetired === undefined ? {} : { fenceRetired: input.fenceRetired }), outcome });
    if (ns === undefined) {
      record("not_found");
      return { ok: false, code: "not_found", error: `namespace ${input.namespace} not found` };
    }
    if (method === "inspect") {
      record("ok");
      return { ok: true, value: this.cluster.inspect(ns) };
    }
    if (method === "probe-fence") {
      const answer = this.probeOf(ns);
      record(answer === "fail" ? "failed" : answer.canary);
      if (answer === "fail") return { ok: false, code: "guard_error", error: "k8s-guard: unknown command 'fence'" };
      return { ok: true, value: this.probeValue(ns, answer) };
    }
    const refused = await this.authority(method, input, ns);
    if (refused !== null) {
      record(`refused:${refused}`);
      return { ok: false, code: refused, error: `refused: ${refused}` };
    }
    if (method === "expire") this.cluster.scaleToZero(ns);
    if (method === "extend") {
      const readRv = ns.recordRv;
      const shown = await this.cli(["lease", "show", input.leaseId]);
      if (this.cluster.replaceExpiry(ns, shown.json.expires_at, readRv) === "conflict") {
        record("refused:record_conflict");
        return { ok: false, code: "record_conflict", error: "the lease record changed under this extend" };
      }
    }
    if (method === "down" && ns.premade) return this.claimedDown(input, ns, record);
    if (method === "down") {
      if (this.failDown) {
        record("failed");
        return { ok: false, code: "api_error", error: "the API refused the delete" };
      }
      this.cluster.delete(ns);
      if (this.loseNextDownResponse) {
        this.loseNextDownResponse = false;
        record("lost");
        throw new Error("the response was lost");
      }
      record("ok");
      // As the real guard: the deletion started; pods may still be terminating.
      return { ok: true, terminating: ns.pods.length > 0, gpu_pods_left: ns.pods.length };
    }
    record("ok");
    return { ok: true };
  }

  /**
   * The real guard's teardown of a claimed namespace: resolve each open attempt from what storage
   * shows, delete the lease's objects, and report complete only when nothing of the lease is left.
   * It never writes the Namespace.
   */
  private async claimedDown(input: any, ns: FakeNamespace, record: (outcome: string) => void): Promise<unknown> {
    const shown = (await this.cli(["lease", "show", input.leaseId])).json;
    const resolutions: Array<{ attempt: string; outcome: string }> = [];
    let unresolved = 0;
    for (const a of shown.open_attempts ?? []) {
      // A create resolves only by its own stamp in storage: a 404, or another object holding the name, proves
      // nothing, since the name can be free again while the create is in flight.
      if (ns.stamps.get(a.name) === a.attempt) resolutions.push({ attempt: a.attempt, outcome: "committed" });
      else unresolved += 1;
    }
    if (this.failDown) {
      record("failed");
      return { ok: false, code: "api_error", error: "the API refused the delete" };
    }
    for (const [name, lease] of ns.dgdLease) {
      if (lease !== input.leaseId) continue;
      ns.dgds.delete(name);
      ns.dgdLease.delete(name);
      ns.stamps.delete(name);
      for (const pod of ns.pods) if (pod.dgd === name) pod.terminating = true;
    }
    const held = ns.pods.filter((pod) => pod.lease === input.leaseId).length;
    if (this.loseNextDownResponse) {
      this.loseNextDownResponse = false;
      record("lost");
      throw new Error("the response was lost");
    }
    if (unresolved > 0 || held > 0) {
      record("incomplete");
      return { ok: false, code: "teardown_incomplete", error: `${unresolved} attempt(s) unresolved, ${held} leased pod(s) left`, resolutions };
    }
    // The fence: armed before the close, through the drain and after the final read; or, with a
    // retired fence's proof, the label gone and the canary disarmed.
    const answer = this.probeOf(ns);
    const leaseFence = ns.labels[FENCE_LABEL] ?? null;
    let armed: "continuous" | "retired" | "trial";
    if (input.fenceRetired !== undefined) {
      if (leaseFence === "true" || answer === "fail" || answer.canary !== "disarmed") {
        record("refused:fence_not_retired");
        return { ok: false, code: "fence_not_retired", error: `${ns.name} still carries the fence label or its canary is not disarmed` };
      }
      armed = "retired";
    } else if (answer !== "fail" && answer.armed) {
      armed = "continuous";
    } else if (answer !== "fail" && shown.trial === true && answer.canary === "finegrained" && answer.mode === "audit") {
      // A trial lease's teardown under Audit, the canary answered by our entry throughout.
      armed = "trial";
    } else {
      record("incomplete:fence_disarmed");
      // The teardown's probe, as the guard prints it on teardown_incomplete; `extra` is stripped by the host entry.
      const probe =
        answer === "fail"
          ? undefined
          : { canary: answer.canary, mode: answer.mode, scope: answer.scope, armed: answer.armed, ...(answer.cause === undefined ? {} : { cause: answer.cause }), canary_text: `canary: ${answer.canary} (server text)`, mode_text: `mode: ${answer.mode} (server text)` };
      return { ok: false, code: "teardown_incomplete", error: "a fence probe in the drain was not armed", resolutions, fence_disarmed: true, ...(probe === undefined ? {} : { probe }) };
    }
    record("complete");
    return {
      ok: true,
      complete: true,
      resolutions,
      fence: { lease_id: input.leaseId, seq: shown.claim_seq, state: "closing" },
      drain_monotonic_seconds: 120.4,
      ...(armed === "retired" ? {} : { max_probe_gap_seconds: 5.2 }),
      armed,
      lease_fence: leaseFence,
      ...this.downReport,
    };
  }

  /**
   * An agent's `k8s-guard apply` in a claimed namespace: the slot, an attempt recorded before the
   * write, then the write. With `pause`, the write is in flight and the guard dies: no resolve, no op end.
   */
  async claimedApply(leaseId: string, thread: string, ns: FakeNamespace, dgd: string, gpus: number, attempt: string, opts: { pause?: boolean } = {}): Promise<{ code: number; json: any }> {
    const begin = await this.cli(["lease", "op", "begin", leaseId], thread);
    if (begin.code !== 0) return begin;
    const opened = await this.cli(["lease", "attempt", "begin", leaseId, begin.json.token, "--attempt", attempt, "--verb", "create", "--kind", "DynamoGraphDeployment", "--name", dgd], thread);
    if (opened.code !== 0) return opened;
    if (opts.pause) {
      ns.pending.push({ attempt, dgd, gpus, lease: leaseId });
      return opened;
    }
    this.cluster.landLeased(ns, dgd, gpus, leaseId, attempt);
    await this.cli(["lease", "attempt", "resolve", leaseId, attempt, "--outcome", "committed"], thread);
    return this.cli(["lease", "op", "end", leaseId, begin.json.token], thread);
  }

  /**
   * An agent's `k8s-guard apply`: take the slot, check the combined
   * allocation, then land. `land` is returned unrun when `pause` is set,
   * to model a request that stalls after its final check.
   */
  async apply(
    leaseId: string,
    thread: string,
    ns: FakeNamespace,
    dgd: string,
    gpus: number,
    opts: { pause?: boolean } = {},
  ): Promise<{ began: boolean; code?: string; land: () => Promise<void> }> {
    const begin = await this.cli(["lease", "op", "begin", leaseId], thread);
    if (begin.code !== 0) return { began: false, code: begin.json.code, land: async () => undefined };
    const shown = (await this.cli(["lease", "show", leaseId])).json;
    const current = [...ns.dgds.entries()].filter(([name]) => name !== dgd).reduce((a, [, n]) => a + n, 0);
    if (current + gpus > shown.gpus) {
      await this.cli(["lease", "op", "end", leaseId, begin.json.token], thread);
      return { began: true, code: "over_lease", land: async () => undefined };
    }
    const land = async () => {
      // The guard's last check is before the call; the call itself is not fenced.
      this.cluster.setDgd(ns, dgd, gpus);
    };
    if (opts.pause) return { began: true, land };
    if (Date.parse(begin.json.deadline) <= this.clock.now()) {
      return { began: true, code: "slot_lapsed", land: async () => undefined };
    }
    await land();
    const end = await this.cli(["lease", "op", "end", leaseId, begin.json.token], thread);
    if (end.json.state !== "active") this.cluster.scaleToZero(ns);
    return { began: true, land: async () => undefined };
  }

  /** The owner's `k8s-guard down`: release through the plugin, then delete with the UID as precondition. */
  async ownerDown(leaseId: string, thread: string, ns: FakeNamespace): Promise<{ code: number; json: any }> {
    const released = await this.cli(["lease", "release", leaseId], thread);
    if (released.code !== 0) return released;
    const current = this.cluster.get(ns.cluster, ns.name);
    if (current !== undefined && current.uid === ns.uid) this.cluster.delete(current);
    return released;
  }

  /** One run of the offline timer (k8s-sweep --enforce): it reads only `expires-at`. */
  offlineTimerRun(graceMs: number): void {
    for (const ns of this.cluster.namespaces.values()) {
      if (ns.expiresAt === null) continue;
      const expires = Date.parse(ns.expiresAt);
      if (expires > this.clock.now()) continue;
      this.cluster.scaleToZero(ns);
      if (expires + graceMs <= this.clock.now()) this.cluster.delete(ns);
    }
  }

  writes(): GuardCall[] {
    return this.calls.filter((call) => call.method !== "inspect");
  }
}

export type ThreadFate = "live" | "archived" | "deleted" | "missing" | "error";

/** bb's thread lookup, faked: each thread is live unless a test says otherwise. */
export class FakeThreads {
  readonly fates = new Map<string, ThreadFate>();
  get = async ({ threadId }: { threadId: string }) => {
    const fate = this.fates.get(threadId) ?? "live";
    if (fate === "missing") throw Object.assign(new Error("not found"), { status: 404, code: "thread_not_found" });
    if (fate === "error") throw Object.assign(new Error("bb is restarting"), { status: 503 });
    return makeThreadResponse({
      id: threadId,
      archivedAt: fate === "archived" ? T0 : null,
      deletedAt: fate === "deleted" ? T0 : null,
    } as never);
  };
}

export interface SetupOptions {
  /** `fence probe`'s answer for every namespace a test does not set. Unset: a guard without `fence probe`. */
  fence?: ProbeAnswer;
  /** The plugin's fence gate. Unset: the production default, the contract's rule. */
  fenceGate?: K8sLeasesOptions["fenceGate"];
  /** The plugin's drain minimum. Unset: the production constant. */
  drainMs?: number;
  /** Fault injection for the claim transaction. */
  faults?: { claim?: (phase: "before-commit" | "after-commit") => void };
}

/** A call from the plugin to a host: the host entry's contract holds both ways, so a shape it would refuse fails the test. */
async function hostCall(guard: FakeGuard, method: string, input: unknown, hostId: string): Promise<unknown> {
  const contract = (hostContract as unknown as Record<string, { input: { parse(v: unknown): unknown }; output: { parse(v: unknown): unknown } }>)[method]!;
  contract.input.parse(input);
  const output = await guard.handle(method, input, hostId);
  contract.output.parse(output);
  return output;
}

export async function setup(settings: Record<string, string | number> = {}, options: SetupOptions = {}) {
  const clock = new Clock();
  const cluster = new FakeCluster();
  const guard = new FakeGuard(cluster, clock);
  if (options.fence !== undefined) guard.probeDefault = options.fence;
  const threads = new FakeThreads();
  let ids = 0;
  const factory = createK8sLeasesPlugin({
    now: clock.now,
    newLeaseId: () => `lse_test${String(++ids).padStart(6, "0")}`,
    newNvcfId: () => `nvcf_test${String(++ids).padStart(6, "0")}`,
    newToken: () => `tok_${String(++ids).padStart(6, "0")}`,
    // Production ticks only start work; a test tick settles it, bounded so a stalled fake cannot hang the suite.
    tickWaitMs: 2_000,
    ...(options.fenceGate === undefined ? {} : { fenceGate: options.fenceGate }),
    ...(options.drainMs === undefined ? {} : { drainMs: options.drainMs }),
    ...(options.faults === undefined ? {} : { faults: options.faults }),
  });
  const created = createFakePluginHost({
    pluginId: "k8s-leases",
    settings: { ...BASE_SETTINGS, ...settings },
    sdk: { threads: { get: threads.get } as never },
    experimental_callHostRpc: ({ method, input, hostId }) => hostCall(guard, method, input, hostId),
  });
  await factory(created.bb);
  // A reload hands back a new host; every driver below goes through the current one.
  let current = created;
  const cli: Cli = async (argv, threadId) => {
    const result = await current.harness.behavior.runCli(argv, threadId === undefined ? {} : { threadId });
    let json: any = null;
    try {
      json = JSON.parse(result.stdout);
    } catch {
      json = { raw: result.stdout, stderr: result.stderr };
    }
    return { code: result.exitCode, json };
  };
  guard.cli = cli;
  const tick = () => current.harness.behavior.runSchedule("reconcile");

  /** Make a namespace the guard would have made, and take a lease on it. */
  async function lease(
    thread: string,
    name: string,
    gpus: number,
    opts: { cluster?: string; gpuType?: string; hours?: number } = {},
  ): Promise<{ id: string; ns: FakeNamespace; result: { code: number; json: any } }> {
    const clusterName = opts.cluster ?? CLUSTER_A;
    const ns = cluster.get(clusterName, name) ?? cluster.create(clusterName, name, thread, { gpuType: opts.gpuType });
    const result = await acquire(thread, ns, gpus, opts);
    return { id: result.json.lease_id, ns, result };
  }

  function acquire(
    thread: string,
    ns: FakeNamespace,
    gpus: number,
    opts: { gpuType?: string; hours?: number; asThread?: string; uid?: string; clusterName?: string } = {},
  ) {
    return cli(
      [
        "lease",
        "acquire",
        "--cluster",
        opts.clusterName ?? ns.cluster,
        "--namespace",
        ns.name,
        "--uid",
        opts.uid ?? ns.uid,
        "--thread",
        thread,
        "--gpu-type",
        opts.gpuType ?? ns.gpuType,
        "--gpus",
        String(gpus),
        "--hours",
        String(opts.hours ?? 2),
      ],
      opts.asThread ?? thread,
    );
  }

  async function reload() {
    current = await current.harness.lifecycle.reload(factory);
  }

  /** `k8s-guard ns claim`'s acquire: owner from the calling thread, a request id, the expected predecessor. */
  function claim(
    thread: string,
    ns: FakeNamespace,
    gpus: number,
    opts: { request?: string; replaces?: string; uid?: string; gpuType?: string; hours?: number; thread?: string; trial?: boolean } = {},
  ) {
    const argv = [
      "lease", "acquire", "--claim",
      "--request", opts.request ?? `req_${thread.slice(4)}${String(gpus).padStart(4, "0")}`,
      "--replaces", opts.replaces ?? "none",
      "--cluster", ns.cluster,
      "--namespace", ns.name,
      "--uid", opts.uid ?? ns.uid,
      "--gpu-type", opts.gpuType ?? ns.gpuType,
      "--gpus", String(gpus),
      "--hours", String(opts.hours ?? 2),
    ];
    if (opts.thread !== undefined) argv.push("--thread", opts.thread);
    if (opts.trial === true) argv.push("--audit-trial");
    return cli(argv, thread);
  }

  return {
    get bb() {
      return current.bb;
    },
    get harness() {
      return current.harness;
    },
    clock, cluster, guard, threads, cli, tick, lease, acquire, claim, reload, factory };
}

/** Run ticks, one minute apart, until `done` or `max` ticks. */
export async function ticksUntil(world: Awaited<ReturnType<typeof setup>>, done: () => boolean, max = 10): Promise<number> {
  for (let n = 1; n <= max; n += 1) {
    world.clock.advance(MIN);
    await world.tick();
    if (done()) return n;
  }
  return -1;
}
