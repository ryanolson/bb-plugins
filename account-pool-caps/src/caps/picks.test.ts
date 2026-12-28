import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeQueueEntry,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountSchema, type PoolProvider } from "../contracts.js";
import { retryAvailabilityMethod } from "../retry-contract.js";
import { createAccountPoolPlugin } from "../server.js";
import { AccountStore } from "../store.js";
import { pickOptionsSchema } from "./contract.js";
import { splitThreadToken } from "./thread-token.js";

const NOW = Date.parse("2026-12-26T18:00:00Z");
const AGENT = { claude: "claude-code", codex: "codex" } as const;
const TOKEN_ENV = {
  claude: "ANTHROPIC_AUTH_TOKEN",
  codex: "CODEX_POOL_AUTH_TOKEN",
} as const;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** Costs $1 on Claude at Opus 5.6 output prices. */
const REPLY = [
  `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "claude-opus-5-6", usage: { input_tokens: 0, output_tokens: 1 } } })}\n\n`,
  `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { input_tokens: 0, output_tokens: 50_000 } })}\n\n`,
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join("");

async function addCodexAccount(
  store: AccountStore,
  index: number,
): Promise<string> {
  const { id } = await store.add(
    {
      provider: "codex",
      kind: "oauth",
      label: `codex ${index}`,
      email: null,
      accountUuid: null,
      codexAccountId: `workspace-${index}`,
      subscriptionType: null,
      rateLimitTier: null,
      enabled: true,
      priority: index * 100,
    },
    {
      kind: "oauth",
      accessToken: `codex-${index}`,
      refreshToken: `refresh-${index}`,
      expiresAt: NOW + 24 * 60 * 60 * 1_000,
    },
  );
  return id;
}

async function createPool(
  options: {
    reply?: (key: string) => Response | null;
    threads?: Record<string, string>;
  } = {},
) {
  const served: string[] = [];
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "bb-picks-"));
  const host = createFakePluginHost({
    pluginId: "account-pool-caps",
    dataDir,
    sdk: {
      hosts: { list: async () => [{ id: "host-one", name: "One" }] },
      system: { providerStates: async () => ({ providers: [] }) },
      plugins: { list: async () => ({ plugins: [] }) },
      threads: {
        get: async ({ threadId }) => ({
          providerId: options.threads?.[threadId] ?? "claude-code",
        }),
        events: {
          list: async () => [
            {
              data: {
                requestId: "creq_one",
                execution: { model: "claude-opus-5-6" },
              },
            },
          ],
        },
      },
    },
  });
  const { behavior, registrations } = host.harness;
  await createAccountPoolPlugin({
    env: {},
    now: () => NOW,
    usageUrl: "https://usage.example/claude",
    codexUsageUrl: "https://usage.example/codex",
    fetch: async (input, init) => {
      if (String(input).startsWith("https://usage.example/"))
        return Response.json({});
      const headers = new Headers(init?.headers);
      const key =
        headers.get("x-api-key") ??
        headers.get("authorization")?.replace("Bearer ", "") ??
        "";
      served.push(key);
      return (
        options.reply?.(key) ??
        new Response(REPLY, {
          headers: { "content-type": "text/event-stream" },
        })
      );
    },
  })(host.bb);
  const ids: Record<string, string> = {};
  const codexAccounts = new AccountStore(
    host.bb.storage.kv,
    path.join(host.bb.storage.experimental_directory(), "accounts"),
  );
  for (const index of [1, 2]) {
    ids[`claude-${index}`] = accountSchema.parse(
      await behavior.callRpc("account.add", {
        provider: "claude",
        apiKey: `claude-${index}`,
        label: `claude ${index}`,
        priority: index * 100,
      }),
    ).id;
    ids[`codex-${index}`] = await addCodexAccount(codexAccounts, index);
  }
  const service = behavior.runService("hub");
  cleanups.push(async () => {
    service.controller.abort();
    await service.done;
    await host.harness.lifecycle.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await vi.waitFor(async () => {
    const { stdout } = await behavior.runCli(["status", "--json"]);
    expect(JSON.parse(stdout ?? "").accepting).toBe(true);
  });
  const token = async (threadId: string, provider: PoolProvider) => {
    const entries = await behavior.resolveProviderEnv(AGENT[provider], {
      threadId,
      projectId: "project-one",
      hostId: "host-one",
    });
    return String(
      entries.find((entry) => entry.name === TOKEN_ENV[provider])?.value,
    );
  };
  return {
    host,
    ids,
    served,
    behavior,
    token,
    mention: registrations.mentionProviders[0]!,
    /** The hook's answer to one message of a thread. */
    send: async (
      threadId: string,
      picked: string[],
      overrides: Parameters<typeof makeMessageDispatchHookContext>[0] = {},
    ) =>
      registrations.hooks["message.dispatch"]!(
        makeMessageDispatchHookContext({
          initiator: "user",
          ...overrides,
          thread: {
            id: threadId,
            providerId: "claude-code",
            status: "pending",
            ...overrides.thread,
          },
          input: {
            text: "hello",
            blocks: [
              {
                type: "text",
                text: "hello",
                mentions: picked.map((id, index) => ({
                  start: index,
                  end: index + 1,
                  resource: {
                    kind: "plugin",
                    pluginId: "account-pool-caps",
                    itemId: `account:${id}`,
                    label: "Picked",
                  },
                })),
              },
            ],
          },
        }),
      ),
    pick: (threadId: string, accountId: string | null) =>
      behavior.callRpc("picks.set", { threadId, accountId }),
    /** One model request from a thread, with the environment bb gives it. */
    ask: async (
      threadId: string,
      provider: PoolProvider = "claude",
      session = threadId,
    ) => {
      const response = await behavior.fetchHttp(
        "POST",
        provider === "claude" ? "/v1/messages" : "/v1/responses",
        {
          headers: {
            authorization: `Bearer ${await token(threadId, provider)}`,
            "content-type": "application/json",
            "session-id": session,
          },
          body: JSON.stringify({
            model: provider === "claude" ? "claude-opus-5-6" : "gpt-5.5",
            metadata: { user_id: JSON.stringify({ session_id: session }) },
          }),
        },
      );
      return { status: response.status, text: await response.text() };
    },
  };
}

describe("picking an account for a new thread", () => {
  /**
   * A new thread has no id while its message is written. A pick that waited
   * on the server for "the next thread" would go to whichever thread bb
   * created first, such as an automation's. The pick is part of the message,
   * so only the thread of that message can get it, in any order.
   */
  it("gives the pick to the thread of its own message, whichever starts first", async () => {
    const pool = await createPool();
    const second = pool.ids["claude-2"]!;
    const decisions = await Promise.all([
      pool.send("thr_before", []),
      pool.send("thr_picked", [second], { initiator: "agent" }),
      pool.send("thr_after", [], { initiator: "agent" }),
    ]);
    expect(decisions).toEqual(Array(3).fill({ action: "proceed" }));
    await Promise.all([pool.ask("thr_after"), pool.ask("thr_before")]);
    expect(pool.served).toEqual(["claude-1", "claude-1"]);
    await pool.ask("thr_picked");
    expect(pool.served.at(-1)).toBe("claude-2");
  });

  it("tells the agent about the pick, and stops a send whose account is gone or off", async () => {
    const pool = await createPool();
    const id = pool.ids["claude-2"]!;
    expect(await pool.mention.resolve(id)).toEqual({
      context: expect.stringContaining('"claude 2"'),
    });
    expect(
      await pool.mention.search({
        trigger: "@",
        query: "",
        projectId: null,
        threadId: null,
        experimental_signal: new AbortController().signal,
      }),
    ).toEqual([]);
    await pool.behavior.callRpc("account.disable", { id });
    await expect(pool.mention.resolve(id)).rejects.toThrow(
      '"claude 2" is turned off',
    );
    await pool.behavior.callRpc("account.remove", { id });
    await expect(pool.mention.resolve(id)).rejects.toThrow("no longer");
  });

  it.each([
    ["another provider's account", "codex-1", {}, "is a Codex account"],
    [
      "an agent without a pool",
      "claude-1",
      { thread: { providerId: "pi" } },
      "only with Claude Code and Codex",
    ],
    [
      "a thread that already runs",
      "claude-2",
      { thread: { status: "idle" as const } },
      "only when it starts a thread",
    ],
  ])("refuses %s", async (_name, account, overrides, message) => {
    const pool = await createPool();
    expect(
      await pool.send("thr_one", [pool.ids[account]!], overrides),
    ).toEqual({ action: "reject", message: expect.stringContaining(message) });
  });

  it("refuses two accounts, and any pick while routing is off", async () => {
    const pool = await createPool();
    const id = pool.ids["claude-1"]!;
    expect(
      await pool.send("thr_one", [id, pool.ids["claude-2"]!]),
    ).toMatchObject({ action: "reject" });
    await pool.pick("thr_old", id);
    await pool.behavior.callRpc("routing.set", {
      provider: "claude",
      enabled: false,
    });
    const off = {
      action: "reject",
      message: expect.stringContaining("routing is off"),
    };
    expect(await pool.send("thr_one", [id])).toEqual(off);
    expect(
      await pool.send("thr_old", [], { thread: { status: "idle" } }),
    ).toEqual(off);
    expect(await pool.send("thr_auto", [])).toEqual({ action: "proceed" });
  });

  it("decides once: a queued message and a retry keep the pick", async () => {
    const pool = await createPool();
    const [first, second] = [pool.ids["claude-1"]!, pool.ids["claude-2"]!];
    await pool.send("thr_one", [second]);
    await pool.pick("thr_one", first);
    const started = { thread: { status: "idle" as const } };
    expect(
      await pool.send("thr_one", [second], {
        ...started,
        queuedMessages: [makeQueueEntry()],
      }),
    ).toEqual({ action: "proceed" });
    expect(
      await pool.send("thr_one", [second], { ...started, initiator: "system" }),
    ).toEqual({ action: "proceed" });
    await pool.ask("thr_one");
    expect(pool.served).toEqual(["claude-1"]);
  });
});

describe("a child thread", () => {
  const childOf = (parentThreadId: string, thread = {}) => ({
    initiator: "agent" as const,
    parentThreadId,
    thread: { parentThreadId, ...thread },
  });

  it.each(["claude", "codex"] as const)(
    "starts on the account picked for its %s parent, at any depth",
    async (provider) => {
      const providerId = AGENT[provider];
      const pool = await createPool({ threads: { thr_parent: providerId } });
      await pool.pick("thr_parent", pool.ids[`${provider}-2`]!);
      for (const [child, parent] of [
        ["thr_child", "thr_parent"],
        ["thr_grandchild", "thr_child"],
      ] as const)
        expect(
          await pool.send(child, [], childOf(parent, { providerId })),
        ).toEqual({ action: "proceed" });
      await pool.ask("thr_child", provider);
      await pool.ask("thr_grandchild", provider);
      expect(pool.served).toEqual([`${provider}-2`, `${provider}-2`]);
    },
  );

  it("starts on Auto under a parent on Auto, or with the other provider", async () => {
    const pool = await createPool();
    await pool.pick("thr_parent", pool.ids["claude-2"]!);
    await pool.send("thr_auto", [], childOf("thr_other"));
    await pool.send(
      "thr_codex",
      [],
      childOf("thr_parent", { providerId: "codex" }),
    );
    await pool.ask("thr_auto");
    await pool.ask("thr_codex", "codex");
    expect(pool.served).toEqual(["claude-1", "codex-1"]);
  });

  it("keeps an account named in its own message", async () => {
    const pool = await createPool();
    await pool.pick("thr_parent", pool.ids["claude-2"]!);
    await pool.send(
      "thr_child",
      [pool.ids["claude-1"]!],
      childOf("thr_parent"),
    );
    await pool.ask("thr_child");
    expect(pool.served).toEqual(["claude-1"]);
  });

  /**
   * The first message of a child can wait in the queue, for a time or for a
   * free slot, while the thread stays pending. Every later message then runs
   * the hook on a pending thread again, and must not bring back the parent's
   * account after a person set the child to Auto.
   */
  it("takes the account only with its first message", async () => {
    const pool = await createPool();
    await pool.pick("thr_parent", pool.ids["claude-2"]!);
    await pool.send("thr_child", [], childOf("thr_parent"));
    await pool.pick("thr_child", null);
    await pool.send(
      "thr_child",
      [],
      childOf("thr_parent", { queuedMessageCount: 1 }),
    );
    await pool.send("thr_child", [], {
      ...childOf("thr_parent"),
      queuedMessages: [makeQueueEntry()],
    });
    await pool.ask("thr_child");
    expect(pool.served).toEqual(["claude-1"]);
  });

  it("does not move a running child when its parent gets an account", async () => {
    const pool = await createPool();
    await pool.send("thr_child", [], childOf("thr_parent"));
    await pool.pick("thr_parent", pool.ids["claude-2"]!);
    expect(
      await pool.send(
        "thr_child",
        [],
        childOf("thr_parent", { status: "idle" }),
      ),
    ).toEqual({ action: "proceed" });
    await pool.ask("thr_child");
    expect(pool.served).toEqual(["claude-1"]);
  });

  it("keeps its account when the parent changes later", async () => {
    const pool = await createPool();
    await pool.pick("thr_parent", pool.ids["claude-2"]!);
    await pool.send("thr_child", [], childOf("thr_parent"));
    await pool.pick("thr_parent", pool.ids["claude-1"]!);
    await pool.ask("thr_child");
    expect(pool.served).toEqual(["claude-2"]);
  });

  it("does not start when the parent's account cannot serve", async () => {
    const pool = await createPool();
    const accountId = pool.ids["claude-2"]!;
    await pool.behavior.callRpc("caps.setAccount", {
      accountId,
      weeklyCapUsd: 1,
    });
    await pool.pick("thr_parent", accountId);
    await pool.ask("thr_parent");
    const start = () => pool.send("thr_child", [], childOf("thr_parent"));
    const refused = (reason: string) => ({
      action: "reject",
      message: expect.stringMatching(
        new RegExp(`"claude 2" ${reason}.*account of its parent thread`),
      ),
    });
    expect(await start()).toEqual(refused("reached its weekly cap"));
    await pool.behavior.callRpc("account.disable", { id: accountId });
    expect(await start()).toEqual(refused("is turned off"));
  });
});

describe("a picked thread in the hub", () => {
  it.each(["claude", "codex"] as const)(
    "uses only its account on %s, and other threads never follow it",
    async (provider) => {
      const pool = await createPool({ threads: { thr_picked: AGENT[provider] } });
      const plain = await pool.token("thr_auto", provider);
      expect(splitThreadToken(plain).threadId).toBeNull();
      await pool.pick("thr_picked", pool.ids[`${provider}-2`]!);
      expect(await pool.token("thr_picked", provider)).toBe(
        `${plain}.thr_picked`,
      );
      expect(await pool.token("thr_auto", provider)).toBe(plain);
      // First, so that the pool has no account in use for others yet.
      await pool.ask("thr_picked", provider);
      await pool.ask("thr_auto", provider);
      await pool.ask("thr_picked", provider);
      // A subagent has its own session and the same environment.
      await pool.ask("thr_picked", provider, "subagent");
      await pool.ask("thr_other", provider);
      const [first, second] = [`${provider}-1`, `${provider}-2`];
      expect(pool.served).toEqual([second, first, second, second, first]);
    },
  );

  it("does not become the pool's current account while that one is off", async () => {
    const pool = await createPool();
    await pool.pick("thr_picked", pool.ids["claude-2"]!);
    await pool.ask("thr_auto");
    const id = pool.ids["claude-1"]!;
    await pool.behavior.callRpc("account.disable", { id });
    await pool.ask("thr_picked");
    await pool.behavior.callRpc("account.enable", { id });
    await pool.ask("thr_later");
    expect(pool.served).toEqual(["claude-1", "claude-2", "claude-1"]);
  });

  it("moves a running conversation, and Auto leaves it where it is", async () => {
    const pool = await createPool();
    await pool.ask("thr_one");
    await pool.pick("thr_one", pool.ids["claude-2"]!);
    await pool.ask("thr_one");
    await pool.pick("thr_one", null);
    await pool.ask("thr_one");
    await pool.ask("thr_other");
    expect(pool.served).toEqual([
      "claude-1",
      "claude-2",
      "claude-2",
      "claude-1",
    ]);
  });

  it("obeys the weekly cap and names the account instead of falling back", async () => {
    const pool = await createPool();
    const accountId = pool.ids["claude-2"]!;
    await pool.behavior.callRpc("caps.setAccount", {
      accountId,
      weeklyCapUsd: 1,
    });
    await pool.pick("thr_one", accountId);
    expect((await pool.ask("thr_one")).status).toBe(200);
    expect(await pool.send("thr_new", [accountId])).toEqual({
      action: "reject",
      message: expect.stringContaining('"claude 2" reached its weekly cap'),
    });
    await expect(pool.pick("thr_two", accountId)).rejects.toThrow(
      "reached its weekly cap",
    );
    const capped = await pool.ask("thr_one", "claude", "new-session");
    expect(capped.status).toBe(429);
    expect(capped.text).toContain("claude 2");
    expect(capped.text).toContain("reached its weekly cap");
    expect(capped.text).toContain("2026-12-28T08:00:00.000Z");
    expect(pool.served).toEqual(["claude-2"]);
    expect(
      await pool.behavior.callRpc(retryAvailabilityMethod, {
        threadId: "thr_one",
        requestId: "creq_one",
      }),
    ).toEqual({
      kind: "blocked",
      retryAt: Date.parse("2026-12-28T08:00:00Z"),
    });
  });

  it("ignores stage percentages for a picked account", async () => {
    const pool = await createPool();
    const [first, second] = [pool.ids["claude-1"]!, pool.ids["claude-2"]!];
    await pool.behavior.callRpc("caps.setAccount", {
      accountId: second,
      weeklyCapUsd: 10,
    });
    await pool.behavior.callRpc("caps.setStages", {
      provider: "claude",
      stages: [
        { accountIds: [second], untilPercent: 5 },
        { accountIds: [first], untilPercent: null },
      ],
    });
    await pool.pick("thr_one", second);
    await pool.ask("thr_one");
    await pool.ask("thr_one", "claude", "after-the-stage");
    await pool.ask("thr_auto");
    expect(pool.served).toEqual(["claude-2", "claude-2", "claude-1"]);
  });

  it("waits for a short hold, also in a session that is new to the account", async () => {
    let held = true;
    const pool = await createPool({
      reply: (key) => {
        if (key !== "claude-2" || !held) return null;
        held = false;
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "1" },
        });
      },
    });
    await pool.pick("thr_one", pool.ids["claude-2"]!);
    const first = pool.ask("thr_one");
    await vi.waitFor(() => expect(pool.served).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = pool.ask("thr_one", "claude", "subagent");
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(pool.served).toEqual(["claude-2", "claude-2", "claude-2"]);
  });

  it("names the account in a long hold, on the first refusal and after it", async () => {
    let held = false;
    const pool = await createPool({
      reply: (key) =>
        key === "claude-2" && held
          ? new Response("slow down", {
              status: 429,
              headers: { "retry-after": "60" },
            })
          : null,
    });
    await pool.pick("thr_one", pool.ids["claude-2"]!);
    await pool.ask("thr_one");
    held = true;
    for (const session of ["thr_one", "thr_one", "new-session"]) {
      const answer = await pool.ask("thr_one", "claude", session);
      expect(answer.status).toBe(429);
      expect(answer.text).toContain("claude 2");
      expect(answer.text).toContain("set it to Auto");
    }
    // Only the first refusal reached the provider.
    expect(pool.served).toEqual(["claude-2", "claude-2"]);
  });

  it.each([
    ["turned off", "account.disable", "is turned off"],
    ["removed", "account.remove", "no longer in the Account Pooler"],
  ])("answers 400 when the account was %s", async (_name, method, message) => {
    const pool = await createPool();
    const id = pool.ids["claude-2"]!;
    await pool.pick("thr_one", id);
    await pool.behavior.callRpc(method, { id });
    const answer = await pool.ask("thr_one");
    expect(answer.status).toBe(400);
    expect(answer.text).toContain(message);
    expect(pool.served).toEqual([]);
  });

  it("reports a refused sign-in without trying another account", async () => {
    const pool = await createPool({
      reply: (key) =>
        key === "claude-2" ? new Response("bad key", { status: 401 }) : null,
    });
    await pool.pick("thr_one", pool.ids["claude-2"]!);
    const answer = await pool.ask("thr_one");
    expect(answer.status).toBe(400);
    expect(answer.text).toContain("sign-in problem: bad key");
    expect(pool.served).toEqual(["claude-2"]);
  });

  it("asks the hub, not a local login, when no account can serve", async () => {
    const pool = await createPool();
    await pool.pick("thr_one", pool.ids["claude-2"]!);
    for (const name of ["claude-1", "claude-2"])
      await pool.behavior.callRpc("account.disable", { id: pool.ids[name]! });
    expect(await pool.token("thr_auto", "claude")).toBe("undefined");
    expect((await pool.ask("thr_one")).status).toBe(400);
  });
});

describe("the account control's data", () => {
  it("lists the thread's accounts and its pick, and forgets deleted threads", async () => {
    const pool = await createPool();
    const id = pool.ids["claude-2"]!;
    const options = async (threadId: string | null, providerId = "codex") => {
      const result = await pool.behavior.callRpc("picks.options", {
        threadId,
        providerId,
      });
      return result === null ? null : pickOptionsSchema.parse(result);
    };
    expect((await options(null))?.accounts.map(({ label }) => label)).toEqual([
      "codex 1",
      "codex 2",
    ]);
    expect(await options(null, "pi")).toBeNull();
    await expect(pool.pick("thr_one", pool.ids["codex-1"]!)).rejects.toThrow(
      "not a Claude account",
    );
    await pool.pick("thr_one", id);
    expect(await options("thr_one")).toMatchObject({
      provider: "claude",
      picked: { accountId: id, label: "claude 2" },
    });
    await pool.behavior.callRpc("bypass.set", {
      threadId: "thr_one",
      bypassed: true,
    });
    expect((await options("thr_one"))?.accounts).toEqual([]);
    const { thread } = makeMessageDispatchHookContext({
      thread: { id: "thr_one" },
    });
    await pool.behavior.emitThreadEvent("thread.deleted", { thread });
    expect((await options("thr_one"))?.picked).toBeNull();
  });
});
