import assert from "node:assert/strict";
import { test } from "node:test";

const id = "host_spark_p";
const latest = "b".repeat(40);
const behind = {
  ok: true, reason: null, running: null, lastUpdate: null,
  targets: { checkedAt: 12345, editedTargets: 0, pendingTargets: 0, editedPaths: [] },
  targetError: null,
  checkout: {
    current: "a".repeat(40), latest, ahead: 0, behind: 2, diverged: false,
    dirty: false, onMain: true,
  },
};

async function fixture(onStatus = async (_input: any): Promise<any> => behind) {
  const { default: plugin } = await import("./server.ts");
  let saved = { holds: "{}" };
  let cli: any;
  const rpc: any = {};
  const rpcOptions = new Map<string, unknown>();
  let schedule: any;
  const cache = new Map();
  const calls: any[] = [];
  const bb = {
    settings: { define: () => ({ get: async () => saved, experimental_set: async (next: typeof saved) => { saved = next; }, onChange() {} }) },
    storage: { kv: { get: (key: string) => cache.get(key), set: async (key: string, value: unknown) => { cache.set(key, value); } } },
    hosts: { experimental_client: () => ({ async call(method: string, input: unknown, options: { hostId: string }) {
      calls.push({ method, input, hostId: options.hostId });
      return method === "status" ? onStatus(input) : { ok: true, id: "b05515b2-7324-4e90-8af0-1a1ec78fcd29", target: latest };
    } }) },
    sdk: { hosts: { list: async () => [
      { id, name: "spark-p", status: "connected" },
      { id: "host_offline", name: "offline", status: "disconnected" },
    ] } },
    cli: { register: (registration: unknown) => { cli = registration; } },
    rpc: { register: (contract: Record<string, unknown>, handlers: object, options?: unknown) => {
      Object.assign(rpc, handlers);
      for (const method of Object.keys(contract)) rpcOptions.set(method, options);
    } },
    background: { schedule: (name: string, cron: string, run: () => Promise<unknown>) => { schedule = { name, cron, run }; } },
    realtime: { publish() {} },
    onDispose() {},
  };
  await plugin(bb as unknown as Parameters<typeof plugin>[0]);
  return { cli, rpc, schedule, calls, rpcOptions, saved: () => saved };
}

const client = { experimental_caller: { kind: "client" } };

test("the schedule checks connected machines, caches status, and never applies", async () => {
  const { rpc, schedule, calls } = await fixture();
  assert.equal(schedule.cron, "*/30 * * * *");
  await schedule.run();
  const rows = await rpc.snapshot(null, client);
  assert.deepEqual(calls.map(({ method, hostId, input }) => [method, hostId, input]), [["status", id, { targets: false }]]);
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

test("a git-only sweep preserves the last on-demand target paths and timestamp", async () => {
  const path = "/test/home/.gitconfig";
  const targetCheck = { ...behind.targets, editedTargets: 1, pendingTargets: 1, editedPaths: [path] };
  const { rpc, schedule, calls } = await fixture(async (input) => ({
    ...behind, targets: input?.targets ? targetCheck : null,
  }));
  await rpc.refresh(null, client);
  await schedule.run();
  const row = (await rpc.snapshot(null, client)).find((r: any) => r.hostId === id);
  assert.deepEqual(calls.map((c) => c.input), [{ targets: true }, { targets: false }]);
  assert.equal(row.status, "blocked");
  assert.equal(row.action, null);
  assert.deepEqual(row.targets, targetCheck);
});

test("already-pulled pending targets get an Update action", async () => {
  const { rpc } = await fixture(async () => ({
    ...behind,
    checkout: { ...behind.checkout, current: latest, behind: 0 },
    targets: { ...behind.targets, pendingTargets: 2 },
  }));
  const row = (await rpc.refresh(null, client)).find((r: any) => r.hostId === id);
  assert.equal(row.status, "pending");
  assert.equal(row.needsUpdate, true);
  assert.equal(row.action?.target, latest);
});

test("unhold is guarded inside a thread and the update RPC is hidden from listings", async () => {
  const { cli, rpcOptions, saved } = await fixture();
  assert.equal((await cli.run(["hold", "--machine", "spark-p", "--reason", "keep it"], {})).exitCode, 0);
  const reply = await cli.run(["unhold", "--machine", "spark-p"], { threadId: "thr_agent" });
  assert.notEqual(reply.exitCode, 0);
  assert.match(reply.stderr, /BB thread/);
  assert.deepEqual(JSON.parse(saved().holds), { [id]: "keep it" });
  assert.deepEqual(rpcOptions.get("update"), { experimental_discoverable: false });
});

test("polling an accepted update does not render templates", async () => {
  const { rpc, calls } = await fixture();
  await rpc.update({ hostId: id, target: latest }, client);
  await rpc.poll(null, client);
  assert.deepEqual(calls.map((c) => [c.method, c.input]), [
    ["update", { target: latest, hold: null }],
    ["status", { targets: false }],
  ]);
});

test("CLI status refreshes Git and leaves target rendering to explicit app checks", async () => {
  const { cli, calls } = await fixture();
  assert.equal((await cli.run(["status", "--json"], {})).exitCode, 0);
  assert.deepEqual(calls.map((call) => call.input), [{ targets: false }]);
});

for (const [git, reason] of [
  [{ dirty: true }, /dirty/i],
  [{ ahead: 1 }, /ahead/i],
  [{ diverged: true }, /diverged/i],
  [{ onMain: false }, /branch main/i],
] as const) {
  test(`CLI checks the ${Object.keys(git)[0]} Git blocker before starting an update`, async () => {
    const { cli, calls } = await fixture(async () => ({ ...behind, checkout: { ...behind.checkout, ...git } }));
    const result = await cli.run(["update", "--machine", "spark-p", "--yes"], {});
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, reason);
    assert.deepEqual(calls.map(({ method, input }) => [method, input]), [["status", { targets: false }]]);
  });
}

test("CLI status reports an already-current run as a no-op", async () => {
  const { cli } = await fixture(async () => ({
    ...behind,
    checkout: { ...behind.checkout, current: latest, behind: 0 },
    lastUpdate: { outcome: "noop", exitCode: 0, tail: ["The dotfiles are already current."] },
  }));
  const result = await cli.run(["status"], {});
  assert.match(result.stdout, /Last update already current/);
  assert.doesNotMatch(result.stdout, /failed/i);
});
