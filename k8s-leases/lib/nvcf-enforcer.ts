// What each tick does for each WCIE/NVCF deployment. This is deliberately a
// sibling of the Kubernetes enforcer: NVCF's states, target, and completion
// rule are different, and neither enforcer interprets the other's rows.
import type { GuardFailure, NvcfDownOk, NvcfInspect } from "./contract.ts";
import { within, type ThreadFate } from "./enforcer.ts";
import type { Hosts } from "./hosts.ts";
import type { Config } from "./settings.ts";
import type { NvcfDeploymentRow, Store } from "./store.ts";

export type NvcfGuardMethod = "nvcf-inspect" | "nvcf-down";
type InspectResult = { ok: true; value: NvcfInspect } | GuardFailure;
type DownResult = NvcfDownOk | GuardFailure;

export interface NvcfEnforcerDeps {
  store: Store;
  now: () => number;
  hosts: Hosts<NvcfGuardMethod>;
  target: (row: NvcfDeploymentRow, cfg: Config) => unknown;
  threadFate: (threadId: string) => Promise<ThreadFate>;
  log: (text: string) => void;
  changed: () => void;
  disposed: () => boolean;
  threadCheckMs: number;
  stuckMs: number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describe(row: NvcfDeploymentRow): string {
  const fn = row.function_id === null || row.version_id === null ? "no function ids" : `${row.function_id}:${row.version_id}`;
  const mr = row.mr_url ?? (row.mr_iid === null ? "no MR" : `MR ${row.mr_iid}`);
  return `NVCF deployment ${row.id} (${row.name}, ${fn}, ${mr})`;
}

/** NVCF says the function is gone or inactive; without an MR there is nothing more to wait for. */
function externallyComplete(inspect: NvcfInspect): boolean {
  const inactive = inspect.status === "INACTIVE" || inspect.status === "NOT_FOUND" || inspect.deployment_status === "INACTIVE" || inspect.deployment_status === "NOT_FOUND";
  if (!inactive) return false;
  if (inspect.mr_iid === null) return true;
  return inspect.mr_state === "closed" || inspect.mr_state === "merged";
}

export function createNvcfEnforcer(deps: NvcfEnforcerDeps) {
  const downs = new Map<string, Promise<boolean>>();
  const threadChecks = new Map<string, Promise<void>>();

  function observed<T>(work: Promise<T>, what: string): Promise<T> {
    work.catch((error) => {
      if (!deps.disposed()) deps.log(`${what} failed: ${message(error)}`);
    });
    return work;
  }

  function noteStuck(row: NvcfDeploymentRow): void {
    if (row.down_first_at === null || deps.now() - row.down_first_at < deps.stuckMs) return;
    deps.store.flagOnce(row.id, "nvcf_teardown_failing", `${describe(row)}: teardown has not completed after ${Math.round(deps.stuckMs / 60_000)} min. Its GPUs stay charged.`);
  }

  /** Refresh NVCF and MR state. In teardown this also detects a teammate's manual undeploy. */
  async function inspect(row: NvcfDeploymentRow, cfg: Config): Promise<void> {
    if ((row.function_id === null || row.version_id === null) && row.mr_iid === null) return;
    try {
      const answer = await deps.hosts.one<InspectResult>("nvcf-inspect", deps.target(row, cfg));
      if (!answer.result.ok) {
        deps.store.nvcfNoteReport(row.id, `inspect refused (${answer.result.code}): ${answer.result.error}`);
        return;
      }
      const value = answer.result.value;
      deps.store.nvcfNoteSeen(row.id, answer.hostId, value.status ?? value.deployment_status ?? null, value.mr_state);
      const fresh = deps.store.nvcfFind(row.id);
      if (fresh !== undefined && (fresh.state === "revoking" || fresh.state === "releasing") && externallyComplete(value)) {
        deps.store.nvcfEnd(row.id, value.status ?? value.deployment_status ?? null, value.mr_state);
      }
      deps.changed();
    } catch (error) {
      if (!deps.disposed()) deps.store.nvcfNoteReport(row.id, `inspect failed: ${message(error)}`);
    }
  }

  /** Run one `nvcf-down` at a time for this deployment. True means the GPUs are free. */
  function down(row: NvcfDeploymentRow, cfg: Config): Promise<boolean> {
    const running = downs.get(row.id);
    if (running !== undefined) return running;
    const work = observed(
      (async () => {
        deps.store.nvcfMarkDownStarted(row.id);
        let result: DownResult;
        try {
          result = (await deps.hosts.one<DownResult>("nvcf-down", deps.target(row, cfg))).result;
        } catch (error) {
          const detail = `nvcf-down failed: ${message(error)}`;
          if (deps.store.nvcfNoteFailure(row.id, detail)) {
            deps.store.flagOnce(row.id, "nvcf_teardown_failing", `${describe(row)}: ${detail}`);
          }
          return false;
        }
        if (result.ok) {
          if (result.complete) {
            deps.store.nvcfEnd(row.id, result.status ?? null, result.mr_state ?? null);
            deps.changed();
            return true;
          }
          deps.store.nvcfNoteReport(row.id, `NVCF is still draining (${result.status ?? "status unknown"}, MR ${result.mr_state ?? "unknown"}); teardown will retry.`);
          noteStuck(deps.store.nvcfGet(row.id));
          deps.changed();
          return false;
        }
        if (result.code === "undeploy_forbidden") {
          deps.store.nvcfNoteReport(row.id, `undeploy forbidden: ${result.error}`);
          deps.store.flagOnce(
            row.id,
            "nvcf_undeploy_forbidden",
            `${describe(row)}: NGC returned 403 on undeploy; ask a WCIE teammate to run \`ngc cf function deploy remove ${row.function_id}:${row.version_id} --graceful\`. The plugin keeps watching and completes automatically once the function is INACTIVE and the MR is closed.`,
          );
          deps.changed();
          return false;
        }
        if (result.code === "not_qa_function" || result.code === "mr_not_draft") {
          deps.store.nvcfNoteReport(row.id, `teardown refused (${result.code}): ${result.error}`);
          deps.store.flagOnce(row.id, "nvcf_teardown_refused", `${describe(row)}: wcie-nvcf-guard refused teardown (${result.code}): ${result.error}`);
          deps.changed();
          return false;
        }
        const detail = `nvcf-down failed (${result.code}): ${result.error}`;
        if (deps.store.nvcfNoteFailure(row.id, detail)) {
          deps.store.flagOnce(row.id, "nvcf_teardown_failing", `${describe(row)}: ${detail}`);
        }
        deps.changed();
        return false;
      })().finally(() => downs.delete(row.id)),
      `NVCF deployment ${row.id}: down`,
    );
    downs.set(row.id, work);
    return work;
  }

  /** bb's thread lookup; a gone thread revokes and starts teardown immediately. */
  function checkThread(row: NvcfDeploymentRow, cfg: Config): Promise<void> {
    const running = threadChecks.get(row.id);
    if (running !== undefined) return running;
    const lookup = deps.threadFate(row.thread_id);
    const check = observed(
      (async () => {
        let fate: ThreadFate = "unknown";
        if (await within(lookup, deps.threadCheckMs)) fate = await lookup;
        if (fate !== "archived" && fate !== "deleted" && fate !== "missing") return;
        const fresh = deps.store.nvcfFind(row.id);
        if (fresh === undefined || (fresh.state !== "pending" && fresh.state !== "active")) return;
        const revoked = deps.store.nvcfRevoke(row.id, `thread_${fate}`);
        deps.changed();
        await down(revoked, cfg);
      })().finally(() => threadChecks.delete(row.id)),
      `NVCF deployment ${row.id}: thread check`,
    );
    threadChecks.set(row.id, check);
    return check;
  }

  /** Start all work for one deployment, awaiting nothing before it starts. Never rejects. */
  function dispatch(id: string, cfg: Config): Promise<void> {
      const parts: Promise<unknown>[] = [];
      try {
        deps.store.nvcfSweepExpired();
        const row = deps.store.nvcfFind(id);
        if (row === undefined || !["pending", "active", "revoking", "releasing"].includes(row.state)) return Promise.resolve();
        if (row.state === "pending" || row.state === "active") {
          parts.push(checkThread(row, cfg));
          parts.push(observed(inspect(row, cfg), `NVCF deployment ${id}: inspect`));
        } else {
          parts.push(down(row, cfg));
        }
      } catch (error) {
        if (!deps.disposed()) deps.log(`NVCF deployment ${id}: dispatch failed: ${message(error)}`);
      }
      return Promise.allSettled(parts).then(() => undefined);
  }

  return {
    dispatch,

    /** Revoke every live deployment of a thread bb reports gone, then start teardown. */
    threadGone(threadId: string, fate: "archived" | "deleted" | "missing", cfg: Config): Promise<void> {
      const work = deps.store
        .nvcfLiveForThread(threadId)
        .map((row) => dispatch(deps.store.nvcfRevoke(row.id, `thread_${fate}`).id, cfg));
      return Promise.all(work).then(() => undefined);
    },
  };
}

export type NvcfEnforcer = ReturnType<typeof createNvcfEnforcer>;
