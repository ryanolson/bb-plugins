import assert from "node:assert/strict";
import { test } from "node:test";
import type { Machine } from "./contract.ts";
import { updatable, updateAll } from "./status-view.ts";

const sha = (c: string) => c.repeat(40);
function row(name: string, action: boolean): Machine {
  return {
    hostId: `host_${name}`, name, checkedAt: 1, status: action ? "behind" : "held", reason: action ? null : "hold",
    checkout: null, targets: null, targetError: null, running: null, lastUpdate: null,
    current: sha("a"), latest: sha("b"), needsUpdate: action,
    action: action ? { kind: "update", label: "Update", target: sha("b") } : null,
  } as Machine;
}

test("updatable keeps only rows that offer an Update action", () => {
  const rows = [row("a", true), row("held", false), row("b", true)];
  assert.deepEqual(updatable(rows).map((r) => r.name), ["a", "b"]);
});

test("updateAll starts every updatable machine with its own target and reports failures by name", async () => {
  const rows = [row("a", true), row("held", false), row("b", true), row("c", true)];
  const calls: Array<{ hostId: string; target: string }> = [];
  const result = await updateAll(rows, async (input) => {
    calls.push(input);
    if (input.hostId === "host_b") throw new Error("Found 1 locally edited target(s).");
  });
  assert.deepEqual(calls.map((c) => c.hostId).sort(), ["host_a", "host_b", "host_c"]);
  assert.ok(calls.every((c) => c.target === sha("b")));
  assert.deepEqual(result.started, ["a", "c"]);
  assert.deepEqual(result.failed, [{ name: "b", message: "Found 1 locally edited target(s)." }]);
});

test("updateAll does nothing when no machine is updatable", async () => {
  let called = false;
  const result = await updateAll([row("held", false)], async () => { called = true; });
  assert.equal(called, false);
  assert.deepEqual(result, { started: [], failed: [] });
});
