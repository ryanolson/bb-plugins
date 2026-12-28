import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  accountSchema,
  statusReportSchema,
  type AccountSummary,
} from "../contracts.js";
import { retryAvailabilityMethod } from "../retry-contract.js";
import { createAccountPoolPlugin } from "../server.js";
import { AccountStore } from "../store.js";
import { spendReportMethod, spendReportSchema } from "./contract.js";
import { WEEKLY_CAP_REASON, WeeklyCaps } from "./weekly-caps.js";

const NOW = Date.parse("2026-12-26T18:00:00Z");
const WEEK_END = Date.parse("2026-12-28T08:00:00Z");
const OPUS_OUTPUT_USD = 20;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** A Claude reply that costs `usd` at Opus 5.6 output prices. */
function claudeEvents(usd: number): string {
  const usage = {
    input_tokens: 0,
    output_tokens: (usd / OPUS_OUTPUT_USD) * 1_000_000,
  };
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "claude-opus-5-6", usage: { input_tokens: 0, output_tokens: 1 } } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage })}\n\n`,
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("");
}

const EVENT_STREAM = { headers: { "content-type": "text/event-stream" } };

function claudeReply(usd: number): Response {
  return new Response(claudeEvents(usd), EVENT_STREAM);
}

async function createPool(options: {
  reply?: (key: string, url: string) => Response;
  accounts?: number;
}) {
  const reply = options.reply ?? (() => claudeReply(1));
  let time = NOW;
  const served: string[] = [];
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "bb-caps-"));
  const host = createFakePluginHost({
    pluginId: "account-pool-caps",
    dataDir,
    sdk: {
      hosts: { list: async () => [{ id: "host-one", name: "One" }] },
      system: { providerStates: async () => ({ providers: [] }) },
      plugins: { list: async () => ({ plugins: [] }) },
      threads: {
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
  const { behavior } = host.harness;
  await createAccountPoolPlugin({
    env: {},
    now: () => time,
    usageUrl: "https://usage.example/claude",
    codexUsageUrl: "https://usage.example/codex",
    fetch: async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://usage.example/")) return Response.json({});
      const headers = new Headers(init?.headers);
      const key =
        headers.get("x-api-key") ??
        headers.get("authorization")?.replace("Bearer ", "") ??
        "";
      served.push(key);
      return reply(key, url);
    },
  })(host.bb);
  const ids: string[] = [];
  for (let index = 1; index <= (options.accounts ?? 2); index += 1)
    ids.push(
      accountSchema.parse(
        await behavior.callRpc("account.add", {
          provider: "claude",
          apiKey: `key-${index}`,
          label: `Account ${index}`,
          priority: index * 100,
        }),
      ).id,
    );
  const service = behavior.runService("hub");
  cleanups.push(async () => {
    service.controller.abort();
    await service.done;
    await host.harness.lifecycle.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const tokenFor = async (provider: string, name: string) => {
    const entries = await behavior.resolveProviderEnv(provider, {
      threadId: "thread-one",
      projectId: "project-one",
      hostId: "host-one",
    });
    return String(entries.find((entry) => entry.name === name)?.value);
  };
  const token = await tokenFor("claude-code", "ANTHROPIC_AUTH_TOKEN");
  const status = async () =>
    statusReportSchema.parse(
      JSON.parse((await behavior.runCli(["status", "--json"])).stdout),
    );
  await vi.waitFor(async () => expect((await status()).accepting).toBe(true));
  return {
    host,
    ids,
    served,
    status,
    tokenFor,
    advanceTo: (next: number) => {
      time = next;
    },
    account: async (id: string): Promise<AccountSummary> => {
      const found = (await status()).accounts.find((item) => item.id === id);
      if (found === undefined) throw new Error(`No account ${id}`);
      return found;
    },
    ask: (session: string, route = "/v1/messages", parent?: string) =>
      behavior.fetchHttp("POST", route, {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-opus-5-6",
          metadata: {
            user_id: JSON.stringify({
              session_id: session,
              parent_session_id: parent,
            }),
          },
        }),
      }),
    cli: async (...args: string[]) => {
      const result = await behavior.runCli(args);
      expect(result.stderr ?? "").toBe("");
      expect(result.exitCode).toBe(0);
      return result.stdout;
    },
    setCap: (id: string, weeklyCapUsd: number | null) =>
      behavior.callRpc("caps.setAccount", { accountId: id, weeklyCapUsd }),
    report: async () =>
      spendReportSchema.parse(await behavior.callRpc(spendReportMethod, null)),
    retry: () =>
      behavior.callRpc(retryAvailabilityMethod, {
        threadId: "thread-one",
        requestId: "creq_one",
      }),
  };
}

async function finish(response: Response): Promise<void> {
  expect(response.status).toBe(200);
  await response.text();
}

describe("weekly caps in the hub", () => {
  it("counts spend and leaves routing alone without a cap", async () => {
    const pool = await createPool({ reply: () => claudeReply(500) });
    await finish(await pool.ask("a"));
    await finish(await pool.ask("a"));
    await finish(await pool.ask("b"));
    expect(pool.served).toEqual(["key-1", "key-1", "key-1"]);
    const [first, second] = (await pool.report()).accounts;
    expect(first).toMatchObject({
      spentUsd: 1_500,
      requests: 3,
      incompleteRequests: 0,
      weeklyCapUsd: null,
      cappedUntil: null,
    });
    expect(second).toMatchObject({ spentUsd: 0, requests: 0 });
  });

  it("moves new and pinned conversations to the next account at the cap", async () => {
    const pool = await createPool({ accounts: 3 });
    await pool.cli("caps", "config", "--pinned-conversations", "move");
    await pool.setCap(pool.ids[0]!, 2);
    await finish(await pool.ask("a"));
    await finish(await pool.ask("a"));
    expect(pool.served).toEqual(["key-1", "key-1"]);
    await finish(await pool.ask("a"));
    await finish(await pool.ask("b"));
    expect(pool.served.slice(2)).toEqual(["key-2", "key-2"]);
    expect(await pool.account(pool.ids[0]!)).toMatchObject({
      status: "exhausted",
      usageRestriction: { reason: WEEKLY_CAP_REASON, resetAt: WEEK_END },
    });
    expect((await pool.status()).accounts.map(({ id }) => id)).toEqual(
      pool.ids,
    );
  });

  it("releases an account as soon as its cap is raised", async () => {
    const pool = await createPool({ accounts: 1 });
    await pool.setCap(pool.ids[0]!, 1);
    await finish(await pool.ask("a"));
    expect((await pool.ask("b")).status).toBe(429);
    // These store the account's quota again, which must not keep the cap.
    await pool.host.harness.behavior.callRpc("account.refreshUsage", {
      accountId: pool.ids[0]!,
    });
    await pool.host.harness.behavior.callRpc("account.enable", {
      id: pool.ids[0]!,
    });
    await pool.setCap(pool.ids[0]!, 5);
    await finish(await pool.ask("a"));
    expect((await pool.account(pool.ids[0]!)).usageRestriction).toBeNull();
  });

  it("refuses with the week's end when every account is capped, then recovers", async () => {
    const pool = await createPool({});
    for (const id of pool.ids) await pool.setCap(id, 1);
    await finish(await pool.ask("a"));
    await finish(await pool.ask("b"));
    const refused = await pool.ask("c");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBe(
      (WEEK_END - NOW) / 1_000,
    );
    expect(await refused.text()).toContain(new Date(WEEK_END).toISOString());
    expect(await pool.retry()).toEqual({ kind: "blocked", retryAt: WEEK_END });
    expect(pool.served).toHaveLength(2);

    pool.advanceTo(WEEK_END);
    expect(await pool.retry()).toEqual({ kind: "ready" });
    await finish(await pool.ask("d"));
    expect((await pool.report()).accounts.map((item) => item.spentUsd)).toEqual(
      [1, 0],
    );
  });

  it("keeps pinned conversations on a capped account under `finish`", async () => {
    const pool = await createPool({});
    await pool.setCap(pool.ids[0]!, 1);
    await finish(await pool.ask("a"));
    await finish(await pool.ask("b"));
    await finish(await pool.ask("a"));
    expect(pool.served).toEqual(["key-1", "key-2", "key-1"]);
  });

  it("ends that stay once the conversation was idle past the pin lifetime", async () => {
    const pool = await createPool({});
    await pool.setCap(pool.ids[0]!, 1);
    await finish(await pool.ask("a"));
    pool.advanceTo(NOW + 66 * 60 * 1_000);
    await finish(await pool.ask("a"));
    expect(pool.served).toEqual(["key-1", "key-2"]);
  });

  it("sends the subagents of a pinned conversation elsewhere under `finish`", async () => {
    const pool = await createPool({});
    await pool.setCap(pool.ids[0]!, 1);
    await finish(await pool.ask("a"));
    await finish(await pool.ask("child", "/v1/messages", "a"));
    expect(pool.served).toEqual(["key-1", "key-2"]);
  });

  it("caps an account when its reply ends, before the provider closes the stream", async () => {
    const pool = await createPool({
      accounts: 1,
      reply: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) =>
              controller.enqueue(new TextEncoder().encode(claudeEvents(1))),
          }),
          EVENT_STREAM,
        ),
    });
    await pool.setCap(pool.ids[0]!, 1);
    const open = (await pool.ask("a")).body!.getReader();
    await open.read();
    expect((await pool.ask("b")).status).toBe(429);
    await open.cancel();
    expect((await pool.report()).accounts[0]).toMatchObject({
      requests: 1,
      incompleteRequests: 0,
    });
  });

  it("names the week's end when the provider gave no reset time", async () => {
    let limited = false;
    const pool = await createPool({
      accounts: 1,
      reply: () =>
        limited
          ? new Response("{}", {
              status: 429,
              headers: { "anthropic-ratelimit-unified-5h-status": "rejected" },
            })
          : claudeReply(1),
    });
    await finish(await pool.ask("a"));
    limited = true;
    await (await pool.ask("a")).text();
    await pool.setCap(pool.ids[0]!, 1);
    const refused = await pool.ask("a");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBe(
      (WEEK_END - NOW) / 1_000,
    );
    expect(await pool.retry()).toEqual({ kind: "blocked", retryAt: WEEK_END });
  });

  it("reaches a cap that the daily amounts add up to exactly", async () => {
    let usd = 0.1;
    const pool = await createPool({
      accounts: 1,
      reply: () => claudeReply(usd),
    });
    await pool.setCap(pool.ids[0]!, 0.8);
    await finish(await pool.ask("a"));
    pool.advanceTo(NOW + 24 * 60 * 60 * 1_000);
    usd = 0.7;
    await finish(await pool.ask("a"));
    expect((await pool.ask("b")).status).toBe(429);
  });

  /** Replies cost $1 and report a 7d window that resets at `resetAt`. */
  const withWeeklyLimit = (window: { resetAt: number }) => () =>
    new Response(claudeEvents(1), {
      headers: {
        "content-type": "text/event-stream",
        "anthropic-ratelimit-unified-7d-utilization": "0.9",
        "anthropic-ratelimit-unified-7d-reset": String(window.resetAt / 1_000),
        "anthropic-ratelimit-unified-7d-status": "allowed",
      },
    });
  const DAY = 24 * 60 * 60 * 1_000;

  it("counts a limit window from its own start, not from the cap week", async () => {
    // The window ends an hour from now, in the middle of a cap week and a day.
    const window = { resetAt: NOW + DAY / 24 };
    const pool = await createPool({
      accounts: 1,
      reply: withWeeklyLimit(window),
    });
    await finish(await pool.ask("a"));
    const first = async () => (await pool.report()).accounts[0];
    expect((await first())?.limits).toEqual([
      {
        windowMinutes: 10_080,
        utilization: 0.9,
        startsAt: window.resetAt - 7 * DAY,
        resetAt: window.resetAt,
        spend: {
          spentUsd: 1,
          requests: 1,
          incompleteRequests: 0,
          unpricedModels: [],
        },
      },
    ]);

    // The provider starts the next window on the same day and in the same week.
    pool.advanceTo(window.resetAt + 1_000);
    expect((await first())?.limits).toEqual([]);
    window.resetAt += 7 * DAY;
    await finish(await pool.ask("a"));
    await finish(await pool.ask("a"));
    expect((await first())?.limits[0]?.spend?.spentUsd).toBe(2);
    expect((await first())?.spentUsd).toBe(3);

    // The cap week ends inside the window, which keeps its spend.
    pool.advanceTo(WEEK_END + 1_000);
    expect((await first())?.limits[0]?.spend?.spentUsd).toBe(2);
    expect((await first())?.spentUsd).toBe(0);
    expect(await pool.cli("caps")).toContain(
      `7d=90% $2.00 resets ${new Date(window.resetAt).toISOString()}`,
    );
  });

  it("counts the days recorded before requests had a time", async () => {
    const window = { resetAt: NOW + 3 * DAY };
    const pool = await createPool({
      accounts: 1,
      reply: withWeeklyLimit(window),
    });
    await finish(await pool.ask("a"));
    const { bb } = pool.host;
    const db = bb.storage.database();
    db.exec("DROP TABLE caps_recent");
    const accounts = (await pool.status()).accounts;
    const spent = async () => {
      const caps = await WeeklyCaps.create(bb, db, () => NOW + DAY);
      return caps.report(accounts).accounts[0]?.limits[0]?.spend?.spentUsd;
    };
    expect(await spent()).toBe(1);
    expect(await spent()).toBe(1);
  });

  it("does not count token counting or failed requests", async () => {
    const pool = await createPool({
      accounts: 1,
      reply: (_key, url) =>
        url.includes("count_tokens")
          ? Response.json({ input_tokens: 9_000 })
          : new Response("bad request", { status: 400 }),
    });
    await finish(await pool.ask("a", "/v1/messages/count_tokens"));
    const refused = await pool.ask("a");
    expect(refused.status).toBe(400);
    await refused.text();
    expect((await pool.report()).accounts[0]).toMatchObject({ requests: 0 });
  });

  it.each([null, 50])(
    "still answers when counts cannot be stored or read, with the cap at %j",
    async (cap) => {
      const pool = await createPool({ accounts: 1 });
      await pool.setCap(pool.ids[0]!, cap);
      pool.host.bb.storage.database().exec("DROP TABLE caps_usage");
      const response = await pool.ask("a");
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("message_stop");
    },
  );

  it("counts Codex responses, and refuses at the cap as a Codex usage limit", async () => {
    const pool = await createPool({
      accounts: 1,
      reply: () =>
        new Response(
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              model: "gpt-9-new",
              usage: { input_tokens: 0, output_tokens: 100_000 },
            },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const store = new AccountStore(
      pool.host.bb.storage.kv,
      path.join(pool.host.bb.storage.experimental_directory(), "accounts"),
    );
    const { id } = await store.add(
      {
        provider: "codex",
        kind: "oauth",
        label: "Codex",
        email: null,
        accountUuid: null,
        codexAccountId: "workspace",
        subscriptionType: null,
        rateLimitTier: null,
        enabled: true,
        priority: 100,
      },
      {
        kind: "oauth",
        accessToken: "codex-access",
        refreshToken: "codex-refresh",
        expiresAt: NOW + 24 * 60 * 60 * 1_000,
      },
    );
    await pool.host.harness.behavior.callRpc("account.enable", { id });
    const token = await pool.tokenFor("codex", "CODEX_POOL_AUTH_TOKEN");
    const askCodex = () =>
      pool.host.harness.behavior.fetchHttp("POST", "/v1/responses", {
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: "gpt-9-new" }),
      });
    await finish(await askCodex());
    expect(
      (await pool.report()).accounts.find((item) => item.accountId === id),
    ).toMatchObject({
      spentUsd: 5,
      requests: 1,
      unpricedModels: ["gpt-9-new"],
    });
    await pool.setCap(id, 5);
    const refused = await askCodex();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({
      error: { type: "usage_limit_reached", resets_at: WEEK_END / 1_000 },
    });
  });
});

/** A reply with the use of the account's five-hour window, 0 to 1. */
function limitedReply(usd: number, utilization: number): Response {
  return new Response(claudeEvents(usd), {
    headers: {
      ...EVENT_STREAM.headers,
      "anthropic-ratelimit-unified-5h-utilization": String(utilization),
      "anthropic-ratelimit-unified-5h-reset": String(NOW / 1_000 + 3_600),
      "anthropic-ratelimit-unified-5h-status": "allowed",
    },
  });
}

describe("stages", () => {
  const next = async (pool: Awaited<ReturnType<typeof createPool>>) =>
    (await pool.report()).routing[0]?.next;

  it("fills the capped account to 90%, the others to 75%, then the capped one to its cap", async () => {
    let usd = 8.9;
    let used = 0.74;
    const pool = await createPool({
      reply: (key) =>
        key === "key-1" ? claudeReply(usd) : limitedReply(0, used),
    });
    const [capped, other] = pool.ids;
    await pool.setCap(capped!, 10);
    let session = 0;
    const askNew = async () => {
      session += 1;
      await finish(await pool.ask(`new-${session}`));
      return pool.served.at(-1);
    };
    expect(await askNew()).toBe("key-1");
    usd = 0.1;
    expect(await next(pool)).toEqual({ accountId: capped, stage: 0 });
    expect(await askNew()).toBe("key-1");
    expect(await next(pool)).toEqual({ accountId: other, stage: 1 });
    expect(await askNew()).toBe("key-2");
    used = 0.75;
    expect(await askNew()).toBe("key-2");
    expect(await next(pool)).toEqual({ accountId: capped, stage: 2 });
    usd = 1;
    expect(await askNew()).toBe("key-1");
    // Capped, and the other account is past its stage: it still serves.
    expect(await next(pool)).toEqual({ accountId: other, stage: null });
    expect(await askNew()).toBe("key-2");

    await pool.cli("caps", "bump", capped!, "--usd", "5", "--note", "launch");
    expect(await next(pool)).toEqual({ accountId: capped, stage: 2 });
    expect(await askNew()).toBe("key-1");

    pool.advanceTo(WEEK_END);
    expect(await next(pool)).toEqual({ accountId: capped, stage: 0 });
    expect(await askNew()).toBe("key-1");
    expect((await pool.report()).accounts[0]).toMatchObject({
      weeklyCapUsd: 10,
      bumpUsd: 0,
      effectiveCapUsd: 10,
      bumps: [],
    });
    expect(await pool.cli("caps", "bumps")).toContain("No bumps recorded.");
    expect(await pool.cli("caps", "bumps", "--weeks", "2")).toContain(
      `${new Date(NOW).toISOString()}\tAccount 1\t$5.00\tlaunch`,
    );
  });

  it("uses the other accounts before the money that a bump adds", async () => {
    const pool = await createPool({ reply: () => claudeReply(9) });
    await pool.setCap(pool.ids[0]!, 10);
    await pool.cli("caps", "bump", pool.ids[0]!, "--usd", "90");
    await finish(await pool.ask("a"));
    await finish(await pool.ask("b"));
    expect(pool.served).toEqual(["key-1", "key-2"]);
  });

  it("keeps a running conversation where it is when a stage is full", async () => {
    const pool = await createPool({ reply: () => claudeReply(9.5) });
    await pool.setCap(pool.ids[0]!, 10);
    await finish(await pool.ask("a"));
    await finish(await pool.ask("b"));
    await finish(await pool.ask("a"));
    expect(pool.served).toEqual(["key-1", "key-2", "key-1"]);
  });

  it("keeps conversations pinned under earlier stages, as the cutover needs", async () => {
    const pool = await createPool({});
    const [enterprise, current] = pool.ids;
    await pool.setCap(enterprise!, 10);
    await pool.cli("caps", "stages", "claude", current!, enterprise!);
    await finish(await pool.ask("running"));
    await pool.cli("caps", "stages", "claude", "--default");
    await finish(await pool.ask("running"));
    await finish(await pool.ask("new"));
    expect(pool.served).toEqual(["key-2", "key-2", "key-1"]);
  });

  it("fails over in the order of the stages", async () => {
    const pool = await createPool({
      accounts: 3,
      reply: (key) =>
        key === "key-3"
          ? new Response("{}", {
              status: 429,
              headers: { "anthropic-ratelimit-unified-5h-status": "rejected" },
            })
          : claudeReply(1),
    });
    const [first, second, third] = pool.ids;
    await pool.cli(
      ...["caps", "stages", "claude"],
      ...[`${third}:50`, `${second},${first}`],
    );
    await finish(await pool.ask("a"));
    expect(pool.served).toEqual(["key-3", "key-2"]);
  });

  it("fills a stage in its own order, and returns to it after a reset", async () => {
    let used = 0.8;
    const pool = await createPool({
      accounts: 3,
      reply: (key) =>
        key === "key-2" ? limitedReply(1, used) : limitedReply(1, 0.1),
    });
    const [first, second, third] = pool.ids;
    await pool.host.harness.behavior.callRpc("caps.setStages", {
      provider: "claude",
      stages: [{ accountIds: [second, third], untilPercent: 60 }],
    });
    for (const session of ["a", "b", "c"])
      await finish(await pool.ask(session));
    expect(pool.served).toEqual(["key-2", "key-3", "key-3"]);
    pool.advanceTo(NOW + 3_601_000);
    used = 0.1;
    await finish(await pool.ask("d"));
    expect(pool.served.at(-1)).toBe("key-2");

    // No stage names the first account, so it only serves when they cannot.
    for (const id of [second, third])
      await pool.host.harness.behavior.callRpc("account.disable", { id });
    await finish(await pool.ask("e"));
    expect(pool.served.at(-1)).toBe("key-1");
    expect(await next(pool)).toEqual({ accountId: first, stage: null });
  });

  it("counts a percentage to the cent of the cap", async () => {
    const pool = await createPool({ reply: () => claudeReply(89.99998) });
    await pool.setCap(pool.ids[0]!, 100);
    await finish(await pool.ask("a"));
    expect(await next(pool)).toEqual({ accountId: pool.ids[0], stage: 0 });
  });

  it("names an account with quota before one that needs extra usage", async () => {
    const pool = await createPool({
      reply: (key) =>
        key === "key-1"
          ? new Response(claudeEvents(1), {
              headers: {
                ...EVENT_STREAM.headers,
                "anthropic-ratelimit-unified-5h-status": "rejected",
                "anthropic-ratelimit-unified-5h-utilization": "1",
                "anthropic-ratelimit-unified-5h-reset": String(
                  NOW / 1_000 + 3_600,
                ),
                "anthropic-ratelimit-unified-overage-status": "allowed",
              },
            })
          : claudeReply(1),
    });
    const [first, second] = pool.ids;
    await pool.cli("caps", "stages", "claude", `${first},${second}`);
    await finish(await pool.ask("a"));
    expect((await pool.account(first!)).status).toBe("ready");
    expect(await next(pool)).toEqual({ accountId: second, stage: 0 });
    await finish(await pool.ask("b"));
    expect(pool.served).toEqual(["key-1", "key-2"]);
  });

  it("goes back to the default stages, and to none without a cap", async () => {
    const pool = await createPool({});
    const [first, second] = pool.ids;
    const routing = async () => (await pool.report()).routing[0];
    expect(await routing()).toEqual({
      provider: "claude",
      stages: [],
      custom: false,
      next: null,
    });
    await pool.cli("caps", "stages", "claude", `${second}:40`);
    expect(await routing()).toMatchObject({
      custom: true,
      stages: [{ accountIds: [second], untilPercent: 40 }],
    });
    await pool.setCap(first!, 5);
    await pool.cli("caps", "stages", "claude", "--default");
    expect(await routing()).toMatchObject({
      custom: false,
      stages: [
        { accountIds: [first], untilPercent: 90 },
        { accountIds: [second], untilPercent: 75 },
        { accountIds: [first], untilPercent: null },
      ],
    });
  });
});

describe("bumps", () => {
  it("takes back a bump, but not more than was bumped", async () => {
    const pool = await createPool({ accounts: 1 });
    const [id] = pool.ids;
    const bump = (usd: number) =>
      pool.host.harness.behavior.callRpc("caps.bump", {
        accountId: id,
        usd,
        note: null,
      });
    await expect(bump(5)).rejects.toThrow("no weekly cap");
    await pool.setCap(id!, 10);
    await bump(500);
    await bump(-450);
    await expect(bump(-51)).rejects.toThrow("$50.00");
    expect((await pool.report()).accounts[0]).toMatchObject({
      weeklyCapUsd: 10,
      bumpUsd: 50,
      effectiveCapUsd: 60,
      bumps: [{ usd: 500 }, { usd: -450 }],
    });
  });
});

describe("bumps when the week changes", () => {
  const SUNDAY = Date.parse("2026-12-27T20:00:00Z");

  it("keeps a bump and its correction together", async () => {
    const pool = await createPool({ accounts: 1 });
    const [id] = pool.ids;
    await pool.setCap(id!, 10);
    await pool.cli("caps", "bump", id!, "--usd", "50");
    pool.advanceTo(SUNDAY);
    await pool.cli("caps", "bump", id!, "--usd=-50");
    await pool.cli("caps", "config", "--week-starts-on", "sunday");
    expect((await pool.report()).accounts[0]?.effectiveCapUsd).toBe(10);
  });

  it("does not bring back a bump that ended", async () => {
    const pool = await createPool({ accounts: 1 });
    const [id] = pool.ids;
    const effective = async () =>
      (await pool.report()).accounts[0]?.effectiveCapUsd;
    await pool.setCap(id!, 10);
    await pool.cli("caps", "bump", id!, "--usd", "50");
    expect(await effective()).toBe(60);
    pool.advanceTo(WEEK_END);
    expect(await effective()).toBe(10);
    await pool.cli("caps", "config", "--week-starts-on", "friday");
    expect(await effective()).toBe(10);
  });
});

describe("bb pool caps", () => {
  it("sets, shows and removes a cap, and lists recorded tokens", async () => {
    const pool = await createPool({ accounts: 1 });
    const [id] = pool.ids;
    await finish(await pool.ask("a"));
    expect(await pool.cli("caps", "set", id!, "--usd", "12.50")).toContain(
      "$1.00\t$12.50",
    );
    expect(await pool.cli("spend")).toContain(
      "2026-12-26\tAccount 1\tclaude-opus-5-6\tstandard\t0\t0\t0\t50000\t1\t$1.00",
    );
    expect(await pool.cli("caps", "set", id!, "--off")).toContain("$1.00\t-");
    pool.advanceTo(WEEK_END);
    expect(await pool.cli("spend")).toContain("No usage recorded.");
    expect(await pool.cli("spend", "--weeks", "2")).toContain("2026-12-26");
  });

  it("changes the week, and keeps the change after a restart", async () => {
    const pool = await createPool({ accounts: 1 });
    const report = await pool.cli(
      ...["caps", "config", "--time-zone", "UTC"],
      ...["--week-starts-on", "sunday", "--json"],
    );
    expect(spendReportSchema.parse(JSON.parse(report))).toMatchObject({
      weekEndsAt: Date.parse("2026-12-27T00:00:00Z"),
      policy: { timeZone: "UTC", weekStartsOn: "sunday" },
    });
    const { bb } = pool.host;
    const restarted = await WeeklyCaps.create(bb, bb.storage.database(), () =>
      Date.now(),
    );
    expect(restarted.policy()).toEqual({
      timeZone: "UTC",
      weekStartsOn: "sunday",
      pinnedConversations: "finish",
    });
  });

  it.each([
    [["caps", "set", "11111111-1111-4111-8111-111111111111", "--usd", "5"]],
    [["caps", "set", "ID", "--usd", "0"]],
    [["caps", "set", "ID", "--usd", "lots"]],
    [["caps", "set", "ID"]],
    [["caps", "config", "--time-zone", "Mars/Base"]],
    [["caps", "config"]],
    [["caps", "bump", "ID", "--usd", "5"]],
    [["caps", "bump", "ID", "--usd", "0"]],
    [["caps", "stages", "claude"]],
    [["caps", "stages", "codex", "ID"]],
    [["caps", "stages", "claude", "ID:0"]],
    [["caps", "stages", "claude", "ID:101"]],
    [["caps", "stages", "claude", "ID", "--default"]],
  ])("refuses %j", async (args) => {
    const pool = await createPool({ accounts: 1 });
    const result = await pool.host.harness.behavior.runCli(
      args.map((arg) => arg.replace("ID", pool.ids[0]!)),
    );
    expect(result.exitCode).not.toBe(0);
    const { accounts, routing } = await pool.report();
    expect(accounts[0]?.weeklyCapUsd).toBeNull();
    expect(routing[0]?.custom).toBe(false);
  });
});
