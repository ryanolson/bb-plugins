import { cliCommand, defineCli, experimental_PluginRpcRefusal, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  blockedReason, canRetry, holdReason, hostContract, rpcContract, STATUS_TIMEOUT_MS,
  type HostStatus, type Machine,
} from "./contract.ts";
import { CHANNEL, statusLabel } from "./status-view.ts";

const holdsSchema = z.record(z.string().min(1), holdReason);
const cacheKey = (hostId: string) => `status:${hostId}`;
const emptyStatus: HostStatus = { ok: false, checkout: null, reason: null, running: null, lastUpdate: null };
const machineOption = { type: "string", description: "Machine name or host ID", required: true } as const;
type CachedStatus = { checkedAt: number; value: HostStatus };
type Probe = { result: Promise<CachedStatus>; superseded?: Promise<CachedStatus> };
type Host = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>[number];

function readHolds(json: string) {
  return holdsSchema.parse(JSON.parse(json));
}

function validHolds(json: string): boolean {
  try { readHolds(json); return true; }
  catch { return false; }
}

function rowFor(machine: Host, cached: CachedStatus | null, hold: string | null): Machine {
  const { checkout, running, lastUpdate, ok, reason: probeReason } = cached?.value ?? emptyStatus;
  const blocked = machine.status !== "connected" ? "Machine is disconnected."
    : !ok ? probeReason ?? "Status has not been checked."
    : !running && checkout ? blockedReason(checkout) : null;
  const behind = (checkout?.behind ?? 0) > 0;
  const needsUpdate = behind || (checkout !== null && canRetry(checkout, lastUpdate));
  const status = hold !== null ? "held" : blocked !== null ? "blocked" : running ? "updating" : behind ? "behind" : "current";
  return {
    hostId: machine.id, name: machine.name, checkedAt: cached?.checkedAt ?? null,
    status, reason: hold ?? blocked, checkout, running, lastUpdate,
    current: checkout?.current ?? null, latest: checkout?.latest ?? null, needsUpdate,
    action: needsUpdate && hold === null && blocked === null && running === null && checkout !== null
      ? { kind: "update", label: "Update", target: checkout.latest } : null,
  };
}

function unavailable(row: Machine): string {
  if (row.status === "held") return `Machine is held: ${row.reason}`;
  if (row.status === "updating") return "A dotfiles update is already running.";
  return row.reason ?? "The dotfiles are already current.";
}

export default function dotfiles(bb: BbPluginApi) {
  const settings = bb.settings.define({
    holds: {
      type: "string", label: "Holds by host ID", default: "{}",
      experimental_multiline: true,
      experimental_schema: z.string().max(64_000).refine(validHolds, "Enter a JSON object of host IDs and hold reasons."),
    },
  });
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const kv = bb.storage.kv;
  const lifecycle = new AbortController();
  const probes = new Map<string, Probe>();
  const publish = () => {
    if (!lifecycle.signal.aborted) bb.realtime.publish(CHANNEL, null);
  };
  bb.onDispose(() => lifecycle.abort());
  settings.onChange(publish);

  const holds = async () => readHolds((await settings.get()).holds);
  const machines = () => bb.sdk.hosts.list();
  const cachedFor = async (id: string) => await kv.get<CachedStatus>(cacheKey(id)) ?? null;

  function probe(id: string): Promise<CachedStatus> {
    const pending = probes.get(id);
    if (pending) return pending.result;
    const work = (async () => {
      let value: HostStatus;
      try {
        value = await host.call("status", null, { hostId: id, signal: lifecycle.signal, timeoutMs: STATUS_TIMEOUT_MS });
      } catch {
        value = { ...emptyStatus, reason: "The machine did not answer the dotfiles status check." };
      }
      lifecycle.signal.throwIfAborted();
      if (!value.ok || value.running) {
        const previous = (await cachedFor(id))?.value;
        value = { ...value, checkout: value.checkout ?? previous?.checkout ?? null, lastUpdate: value.lastUpdate ?? previous?.lastUpdate ?? null };
      }
      const cached = { checkedAt: Date.now(), value };
      const superseded = probes.get(id)?.superseded;
      if (superseded) return superseded;
      await kv.set(cacheKey(id), cached);
      return cached;
    })().finally(() => probes.delete(id));
    probes.set(id, { result: work });
    return work;
  }

  async function snapshot(refresh = false): Promise<Machine[]> {
    const all = await machines();
    if (refresh) await Promise.all(all.filter((machine) => machine.status === "connected").map((machine) => probe(machine.id)));
    const saved = await holds();
    const rows = await Promise.all(all.map(async (machine) => rowFor(machine, await cachedFor(machine.id), Object.hasOwn(saved, machine.id) ? saved[machine.id] : null)));
    return rows.sort((a, b) => a.name.localeCompare(b.name) || a.hostId.localeCompare(b.hostId));
  }

  // A CLI hold cannot slip between the server's hold check and host acceptance.
  let mutations: Promise<unknown> = Promise.resolve();
  function mutate<T>(work: () => Promise<T>): Promise<T> {
    const next = mutations.then(() => {
      lifecycle.signal.throwIfAborted();
      return work();
    });
    mutations = next.catch(() => undefined);
    return next;
  }

  async function resolveMachine(selector: string, idOnly = false): Promise<Host> {
    const all = await machines();
    const exactId = all.find((machine) => machine.id === selector);
    if (exactId) return exactId;
    const named = idOnly ? [] : all.filter((machine) => machine.name === selector);
    if (named.length > 1) throw new PluginCliError("Machine name is ambiguous. Use its host ID.", { code: "ambiguous_machine" });
    if (named.length === 0) throw new PluginCliError("Machine not found.", { code: "machine_not_found" });
    return named[0];
  }

  async function startUpdate(machine: Host, target?: string, signal?: AbortSignal) {
    return mutate(async () => {
      signal?.throwIfAborted();
      const saved = await holds();
      if (Object.hasOwn(saved, machine.id)) throw new PluginCliError(`Machine is held: ${saved[machine.id]}`, { code: "held" });
      if (machine.status !== "connected") throw new PluginCliError("Machine is disconnected.", { code: "disconnected" });
      if (target === undefined) {
        const row = rowFor(machine, await probe(machine.id), null);
        if (row.action === null) throw new PluginCliError(unavailable(row), { code: "update_blocked" });
        target = row.action.target;
      }
      const callSignal = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
      callSignal.throwIfAborted();
      let reply;
      try {
        reply = await host.call("update", { target, hold: null }, { hostId: machine.id, signal: callSignal, timeoutMs: STATUS_TIMEOUT_MS });
      } catch {
        throw new PluginCliError("The machine did not acknowledge the update. Refresh status to check whether it started.", { code: "update_unconfirmed" });
      }
      if (!reply.ok) throw new PluginCliError(reply.reason, { code: "update_blocked" });
      const previous = await cachedFor(machine.id);
      const now = Date.now();
      const accepted = {
        checkedAt: now,
        value: { ...(previous?.value ?? emptyStatus), ok: true, reason: null, running: { id: reply.id, target: reply.target, startedAt: now } },
      };
      const stored = kv.set(cacheKey(machine.id), accepted).then(() => accepted);
      const pending = probes.get(machine.id);
      if (pending) pending.superseded = stored;
      await stored;
      publish();
      return reply;
    });
  }

  async function setHold(selector: string, reason: string | null) {
    const machine = await resolveMachine(selector);
    await mutate(async () => {
      const saved = await holds();
      const next = new Map(Object.entries(saved));
      if (reason === null) next.delete(machine.id);
      else next.set(machine.id, reason);
      await settings.experimental_set({ holds: JSON.stringify(Object.fromEntries(next)) });
    });
    publish();
    return machine.name;
  }

  bb.background.schedule("status", "*/30 * * * *", async () => { await snapshot(true); publish(); });
  bb.rpc.register(rpcContract, {
    snapshot: () => snapshot(),
    refresh: () => snapshot(true),
    async update({ hostId, target }, context) {
      if (context.experimental_caller.kind !== "client") {
        throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Ryan must start dotfiles updates." });
      }
      try {
        return await startUpdate(await resolveMachine(hostId, true), target);
      } catch (error) {
        if (!(error instanceof PluginCliError)) throw error;
        throw new experimental_PluginRpcRefusal({ code: "conflict", message: error.message });
      }
    },
  });
  bb.cli.register(defineCli({
    name: "dotfiles",
    summary: "Check chezmoi dotfiles status across BB machines",
    commands: {
      status: cliCommand({
        summary: "Refresh and show machine status",
        options: { json: { type: "boolean", description: "Print JSON" } },
        async run({ options }) {
          const rows = await snapshot(true);
          publish();
          if (options.json) return { exitCode: 0, stdout: `${JSON.stringify(rows, null, 2)}\n` };
          const lines = rows.map((row) => {
            const last = row.lastUpdate ? `  Last update ${row.lastUpdate.outcome} (exit ${row.lastUpdate.exitCode})` : "";
            return `${row.name}  ${statusLabel(row)}${last}`;
          });
          return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
        },
      }),
      update: cliCommand({
        summary: "Start a dotfiles update. Ryan only. Agents never run this command.",
        options: { machine: machineOption, yes: { type: "boolean", description: "Confirm the update and its install scripts" } },
        async run({ options }, context) {
          if (context.threadId) throw new PluginCliError("Ryan must start updates from the app or an owner terminal outside a BB thread.", { code: "owner_only" });
          if (!options.yes) throw new PluginCliError("Pass --yes to confirm the update, or click Update in Dotfiles settings.", { code: "confirmation_required" });
          const machine = await resolveMachine(options.machine);
          const reply = await startUpdate(machine, undefined, context.signal);
          return { exitCode: 0, stdout: `Started dotfiles update on ${machine.name} to ${reply.target}. Run bb dotfiles status to see the result.\n` };
        },
      }),
      hold: cliCommand({
        summary: "Hold dotfiles updates on a machine",
        options: { machine: machineOption, reason: { type: "string", description: "Reason shown in status", required: true } },
        async run({ options }) {
          const reason = holdReason.safeParse(options.reason);
          if (!reason.success) throw new PluginCliError("Enter a hold reason of 1 to 500 characters on one line.", { code: "invalid_reason" });
          const name = await setHold(options.machine, reason.data);
          return { exitCode: 0, stdout: `Held dotfiles updates on ${name}.\n` };
        },
      }),
      unhold: cliCommand({
        summary: "Remove the hold on a machine",
        options: { machine: machineOption },
        async run({ options }) {
          const name = await setHold(options.machine, null);
          return { exitCode: 0, stdout: `Cleared the dotfiles hold on ${name}.\n` };
        },
      }),
    },
  }));
}
