import assert from "node:assert/strict";
import { test } from "node:test";

const id = "host_spark_p";
const latest = "b".repeat(40);
const behind = {
  ok: true, reason: null, running: null, lastUpdate: null,
  checkout: {
    current: "a".repeat(40), latest, ahead: 0, behind: 2, diverged: false,
    dirty: false, editedTargets: 0, pendingTargets: 0, onMain: true,
  },
};

async function fixture(onStatus = async () => behind) {
  const { default: plugin } = await import("./server.ts");
  let saved = { holds: "{}" };
  let cli: any;
  let rpc: any;
  let schedule: any;
  const cache = new Map();
  const calls: any[] = [];
  const bb = {
    settings: { define: () => ({ get: async () => saved, experimental_set: async (next: typeof saved) => { saved = next; }, onChange() {} }) },
    storage: { kv: { get: (key: string) => cache.get(key), set: async (key: string, value: unknown) => { cache.set(key, value); } } },
    hosts: { experimental_client: () => ({ async call(method: string, input: unknown, options: { hostId: string }) {
      calls.push({ method, input, hostId: options.hostId });
      return method === "status" ? onStatus() : { ok: true, id: "b05515b2-7324-4e90-8af0-1a1ec78fcd29", target: latest };
    } }) },
    sdk: { hosts: { list: async () => [
      { id, name: "spark-p", status: "connected" },
      { id: "host_offline", name: "offline", status: "disconnected" },
    ] } },
    cli: { register: (registration: unknown) => { cli = registration; } },
    rpc: { register: (_contract: unknown, handlers: unknown) => { rpc = handlers; } },
    background: { schedule: (name: string, cron: string, run: () => Promise<unknown>) => { schedule = { name, cron, run }; } },
    realtime: { publish() {} },
    onDispose() {},
  };
  await plugin(bb as unknown as Parameters<typeof plugin>[0]);
  return { cli, rpc, schedule, calls, saved: () => saved };
}

const client = { experimental_caller: { kind: "client" } };

test("the schedule checks connected machines, caches status, and never applies", async () => {
  const { rpc, schedule, calls } = await fixture();
  assert.equal(schedule.cron, "*/30 * * * *");
  await schedule.run();
  const rows = await rpc.snapshot(null, client);
  assert.deepEqual(calls.map(({ method, hostId }) => [method, hostId]), [["status", id]]);
  assert.equal(rows.find((r: any) => r.hostId === id).status, "behind");
  assert.deepEqual(rows.find((r: any) => r.hostId === id).action, { kind: "update", label: "Update", target: latest });
  assert.equal(rows.find((r: any) => r.hostId === "host_offline").status, "blocked");
});

test("holding a machine stores its ID and removes its Update action even with cached status", async () => {
  const { cli, rpc, schedule, calls, saved } = await fixture();
  await schedule.run();
  const reason = "don't pull dotfiles main until the k8s-leases plugin is verified";
  assert.equal((await cli.run(["hold", "--machine", "spark-p", "--reason", reason], {})).exitCode, 0);
  assert.deepEqual(JSON.parse(saved().holds), { [id]: reason });
  const [row] = (await rpc.snapshot(null, client)).filter((r: any) => r.hostId === id);
  assert.equal(row.status, "held");
  assert.equal(row.reason, reason);
  assert.equal(row.action, null);
  await assert.rejects(rpc.update({ hostId: id, target: latest }, client), /held/i);
  assert.equal(calls.filter((c) => c.method === "update").length, 0);
  assert.equal((await cli.run(["unhold", "--machine", "spark-p"], {})).exitCode, 0);
  assert.deepEqual(JSON.parse(saved().holds), {});
});

test("CLI refreshes on demand and requires an owner confirmation outside a BB thread", async () => {
  const { cli, calls } = await fixture();
  const status = await cli.run(["status", "--json"], {});
  assert.equal(status.exitCode, 0);
  assert.equal(JSON.parse(status.stdout).find((r: any) => r.hostId === id).needsUpdate, true);
  const command = ["update", "--machine", "spark-p"];
  assert.match((await cli.run(command, {})).stderr, /--yes/);
  assert.match((await cli.run([...command, "--yes"], { threadId: "thr_agent" })).stderr, /Ryan/i);
  assert.equal(calls.filter((c) => c.method === "update").length, 0);
  assert.equal((await cli.run([...command, "--yes"], {})).exitCode, 0);
  assert.equal(calls.filter((c) => c.method === "update").length, 1);
});


test("a probe started before acceptance cannot restore a stale Update action", async () => {
  let start!: () => void;
  let release!: (value: typeof behind) => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const reply = new Promise<typeof behind>((resolve) => { release = resolve; });
  const { rpc } = await fixture(() => {
    start();
    return reply;
  });
  const refresh = rpc.refresh(null, client);
  await started;
  await rpc.update({ hostId: id, target: latest }, client);
  release(behind);
  const rows = await refresh;
  assert.equal(rows.find((r: any) => r.hostId === id).status, "updating");
  assert.equal(rows.find((r: any) => r.hostId === id).action, null);
});
