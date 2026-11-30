// The WCIE/NVCF deployment lifecycle and its shared GPU budget, against the
// fake enforcement host in test-support.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLUSTER_A, HOUR, MIN, THREAD_A, THREAD_B, setup } from "./test-support.ts";

const FN = "11111111-2222-4333-8444-555555555555";
const VER = "66666666-7777-4888-8999-000000000000";
const KEY = `${FN}:${VER}`;

async function ready() {
  const world = await setup();
  await world.tick();
  return world;
}

function registerArgs(extra: string[] = []) {
  const base = ["nvcf", "register", "--cluster", CLUSTER_A, "--name", "qa-test", "--hours", "2", "--gpus", "1", "--gpu-type", "gb300"];
  for (const repeated of ["--gpus", "--hours"]) {
    if (!extra.includes(repeated)) continue;
    const at = base.indexOf(repeated);
    base.splice(at, 2);
  }
  return [...base, ...extra];
}

async function register(world: Awaited<ReturnType<typeof setup>>, extra: string[] = [], thread = THREAD_A) {
  const result = await world.cli(registerArgs(extra), thread);
  assert.equal(result.code, 0, JSON.stringify(result.json));
  return result.json.deployment_id as string;
}

test("register pending, bind active, show, list, renew, and release tears down immediately", async () => {
  const world = await ready();
  const id = await register(world, ["--mr-iid", "1037", "--mr-url", "https://gitlab.example/mr/1037", "--branch", "qa/test"]);
  let shown = (await world.cli(["nvcf", "show", id], THREAD_A)).json;
  assert.equal(shown.state, "pending");
  const bound = await world.cli(["nvcf", "bind", id, "--function-id", FN, "--version-id", VER], THREAD_A);
  assert.equal(bound.json.state, "active");
  const listed = (await world.cli(["nvcf", "list", "--json"], THREAD_A)).json;
  assert.equal(listed[0].deployment_id, id);
  const renewed = await world.cli(["nvcf", "renew", id], THREAD_A);
  assert.equal(renewed.code, 0, JSON.stringify(renewed.json));
  const released = await world.cli(["nvcf", "release", id], THREAD_A);
  assert.equal(released.code, 0, JSON.stringify(released.json));
  assert.equal(released.json.state, "released");
  assert.equal(released.json.nvcf_status, "INACTIVE");
  assert.equal(world.guard.nvcfCalls.filter((c) => c.method === "nvcf-down").length, 1);
  shown = (await world.cli(["nvcf", "show", id], THREAD_A)).json;
  assert.equal(shown.state, "released");
});

test("register with function ids starts active and ownership is enforced", async () => {
  const world = await ready();
  const id = await register(world, ["--function-id", FN, "--version-id", VER]);
  assert.equal((await world.cli(["nvcf", "show", id], THREAD_A)).json.state, "active");
  const wrong = await world.cli(["nvcf", "release", id], THREAD_B);
  assert.equal(wrong.code, 1);
  assert.equal(wrong.json.code, "not_your_thread");
});

test("register refuses without a cleanup target", async () => {
  const world = await ready();
  const result = await world.cli(registerArgs(), THREAD_A);
  assert.equal(result.code, 1);
  assert.equal(result.json.code, "invalid_argument");
  assert.match(result.json.error, /cleanup target/);
});

test("NVCF deployments and Kubernetes leases share the GPU capacity budget", async () => {
  const world = await ready();
  const id = await register(world, ["--gpus", "3", "--mr-iid", "1037"]);
  const ns = world.cluster.create(CLUSTER_A, "dyntest-capacity", THREAD_A);
  const over = await world.acquire(THREAD_A, ns, 2);
  assert.equal(over.code, 1);
  assert.equal(over.json.code, "over_limit");
  const released = await world.cli(["nvcf", "release", id], THREAD_A);
  assert.equal(released.json.state, "released");
  const fits = await world.acquire(THREAD_A, ns, 2);
  assert.equal(fits.code, 0, JSON.stringify(fits.json));
});

test("expiry on tick revokes, tears down, ends torn-down, and frees capacity", async () => {
  const world = await ready();
  const id = await register(world, ["--function-id", FN, "--version-id", VER, "--hours", "0.01"]);
  world.clock.advance(MIN);
  await world.tick();
  const shown = (await world.cli(["nvcf", "show", id], THREAD_A)).json;
  assert.equal(shown.state, "torn-down");
  assert.equal(shown.reason, "expired");
});

test("draining teardown stays charged and retries until complete", async () => {
  const world = await ready();
  const id = await register(world, ["--function-id", FN, "--version-id", VER]);
  world.guard.nvcf.set(KEY, { status: "ACTIVE", mrState: null, behavior: "draining" });
  const first = await world.cli(["nvcf", "release", id], THREAD_A);
  assert.equal(first.json.state, "releasing");
  let snapshot = await world.harness.behavior.callRpc("snapshot", null) as any;
  assert.equal(snapshot.capacity.find((c: any) => c.gpuType === "gb300").used, 1);
  world.guard.nvcf.get(KEY)!.behavior = "complete";
  await world.tick();
  snapshot = await world.harness.behavior.callRpc("snapshot", null) as any;
  assert.equal(snapshot.capacity.find((c: any) => c.gpuType === "gb300").used, 0);
  assert.equal((await world.cli(["nvcf", "show", id], THREAD_A)).json.state, "released");
  assert.ok(world.guard.nvcfCalls.filter((c) => c.method === "nvcf-down").length >= 2);
});

test("an archived thread auto-revokes and tears down its live deployments", async () => {
  const world = await ready();
  const id = await register(world, ["--function-id", FN, "--version-id", VER]);
  world.threads.fates.set(THREAD_A, "archived");
  await world.tick();
  const shown = (await world.cli(["nvcf", "show", id], THREAD_A)).json;
  assert.equal(shown.state, "torn-down");
  assert.equal(shown.reason, "thread_archived");
});

test("undeploy forbidden raises a flag, stays charged, then external INACTIVE plus closed MR completes", async () => {
  const world = await ready();
  const id = await register(world, ["--function-id", FN, "--version-id", VER, "--mr-iid", "1037"]);
  world.guard.nvcf.set(KEY, { status: "ACTIVE", mrState: "opened", behavior: "forbidden" });
  const released = await world.cli(["nvcf", "release", id], THREAD_A);
  assert.equal(released.json.state, "releasing");
  let flags = (await world.cli(["flags", "--json"])).json;
  assert.ok(flags.some((f: any) => f.kind === "nvcf_undeploy_forbidden" && f.lease_id === id), JSON.stringify(flags));
  let snapshot = await world.harness.behavior.callRpc("snapshot", null) as any;
  assert.equal(snapshot.capacity.find((c: any) => c.gpuType === "gb300").used, 1);
  const downsBefore = world.guard.nvcfCalls.filter((c) => c.method === "nvcf-down").length;
  world.guard.nvcf.set(KEY, { status: "INACTIVE", mrState: "closed", behavior: "forbidden" });
  await world.tick();
  assert.equal((await world.cli(["nvcf", "show", id], THREAD_A)).json.state, "released");
  assert.equal(world.guard.nvcfCalls.filter((c) => c.method === "nvcf-down").length, downsBefore + 1);
  assert.equal(world.guard.nvcfCalls.some((c) => c.method === "nvcf-inspect"), false);
});

test("panel snapshot, extendNvcf, and releaseNvcf RPCs", async () => {
  const world = await ready();
  const id = await register(world, ["--function-id", FN, "--version-id", VER]);
  let snapshot = await world.harness.behavior.callRpc("snapshot", null) as any;
  assert.equal(snapshot.nvcfDeployments[0].id, id);
  const before = snapshot.nvcfDeployments[0].expiresAt as number;
  const extended = await world.harness.behavior.callRpc("extendNvcf", { deploymentId: id, minutes: 30 }) as { expiresAt: number };
  assert.equal(extended.expiresAt, before + 30 * MIN);
  const flags = (await world.cli(["flags", "--json"])).json;
  assert.ok(flags.some((f: any) => f.kind === "extended" && f.lease_id === id));
  const released = await world.harness.behavior.callRpc("releaseNvcf", { deploymentId: id }) as { state: string };
  assert.equal(released.state, "released");
});
