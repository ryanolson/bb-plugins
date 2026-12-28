// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  spendReportMethod,
  type AccountSpend,
  type SpendReport,
} from "./contract.js";

type Limit = AccountSpend["limits"][number];

const app = await loadPluginApp(() => import("../../app"));
afterEach(() => cleanup());
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-26T18:00:00Z"));
});

function limit(
  windowMinutes: number,
  utilization: number,
  resetAt: number | null,
  spentUsd: number,
): Limit {
  return {
    windowMinutes,
    utilization,
    startsAt: resetAt === null ? null : resetAt - windowMinutes * 60_000,
    resetAt,
    spend:
      resetAt === null
        ? null
        : {
            spentUsd,
            requests: 5,
            incompleteRequests: 0,
            unpricedModels: [],
          },
  };
}

function account(overrides: Partial<AccountSpend> = {}): AccountSpend {
  return {
    accountId: "11111111-1111-4111-8111-111111111111",
    provider: "claude",
    label: "First",
    enabled: true,
    active: true,
    status: "ready",
    limits: [limit(300, 0.21, null, 0)],
    weeklyCapUsd: 100,
    bumps: [],
    bumpUsd: 0,
    effectiveCapUsd: 100,
    spentUsd: 25,
    cappedUntil: null,
    tokens: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 },
    requests: 5,
    incompleteRequests: 0,
    unpricedModels: [],
    ...overrides,
  };
}

const FIRST = account().accountId;
const SECOND = "22222222-2222-4222-8222-222222222222";

function report(
  accounts: AccountSpend[],
  routing: Partial<SpendReport["routing"][number]> = {},
): SpendReport {
  return {
    routing: [
      {
        provider: "claude",
        custom: false,
        stages: [
          { accountIds: [FIRST], untilPercent: 90 },
          { accountIds: [SECOND], untilPercent: 75 },
          { accountIds: [FIRST], untilPercent: null },
        ],
        next: { accountId: FIRST, stage: 0 },
        ...routing,
      },
    ],
    weekStartsAt: Date.parse("2026-12-21T07:00:00Z"),
    weekEndsAt: Date.parse("2026-12-28T07:00:00Z"),
    policy: {
      timeZone: "America/Denver",
      weekStartsOn: "monday",
      pinnedConversations: "move",
    },
    accounts,
  };
}

const CAPPED = account({
  accountId: SECOND,
  label: "Second",
  active: false,
  status: "exhausted",
  spentUsd: 101.5,
  cappedUntil: Date.parse("2026-12-28T07:00:00Z"),
  incompleteRequests: 2,
  limits: [],
});

describe("sidebar footer", () => {
  const [footer] = app.experimentalSidebarFooterItems;

  async function renderFooter(accounts: AccountSpend[]) {
    if (footer?.kind !== "disclosure") throw new Error("No footer disclosure.");
    const view = renderSlot(
      footer,
      { dismiss: vi.fn() },
      { rpc: { [spendReportMethod]: () => report(accounts) } },
    );
    await waitFor(() => view.getByText(/Percent used/u));
    return {
      view,
      percent: (name: string) =>
        view.getByRole("progressbar", { name }).getAttribute("aria-valuenow"),
      hover: async (label: string) => {
        fireEvent.pointerMove(view.getByText(label), { pointerType: "mouse" });
        return (await view.findByRole("tooltip")).textContent;
      },
    };
  }

  const SUBSCRIPTION = account({
    label: "Subscription",
    weeklyCapUsd: null,
    effectiveCapUsd: null,
    spentUsd: 428,
    limits: [
      limit(300, 0.41, Date.parse("2026-12-26T21:30:00Z"), 12),
      limit(10_080, 0.78, Date.parse("2026-12-31T21:00:00Z"), 311),
    ],
  });

  it("shows caps and limits as percentages, without dollars", async () => {
    const { view, percent } = await renderFooter([
      account(),
      CAPPED,
      account({ accountId: "3", label: "Off", enabled: false }),
    ]);
    view.getByText("Active, stage 1");
    view.getByText("Weekly cap reached");
    expect(view.queryByText("Off")).toBeNull();
    expect(view.queryByText(/\$/u)).toBeNull();
    expect(percent("First weekly cap")).toBe("25");
    expect(percent("First 5h limit")).toBe("21");
    expect(percent("Second weekly cap")).toBe("100");
    view.getByText("101%");
  });

  it("shows the time until each limit and each cap resets", async () => {
    const { view } = await renderFooter([SUBSCRIPTION, account()]);
    view.getByText("3h 30m");
    view.getByText("5d 3h");
    view.getByText("1d 13h");
    expect(view.queryByText(/week ends/u)).toBeNull();
  });

  it("shows a subscription's limits, and the API cost of each on hover", async () => {
    const { view, percent, hover } = await renderFooter([SUBSCRIPTION]);
    expect(percent("Subscription 5h limit")).toBe("41");
    expect(percent("Subscription 7d limit")).toBe("78");
    expect(view.queryByText("Cap")).toBeNull();
    const text = await hover("Subscription");
    expect(text).toMatch(
      /5h limit: 41% used, \$12\.00 if paid through the API, resets Sat, Dec 26, 2:30\sPM MST/u,
    );
    expect(text).toMatch(
      /7d limit: 78% used, \$311\.00 if paid through the API, resets Thu, Dec 31, 2:00\sPM MST/u,
    );
    expect(text).not.toContain("428");
  });

  it("shows spend, cap and what was not counted on hover", async () => {
    const { hover } = await renderFooter([CAPPED]);
    expect(await hover("Second")).toMatch(
      /^Cap: \$101\.50 of \$100\.00, resets Mon, Dec 28, 12:00\sAM MST2 of 5 requests ended before their final usage$/u,
    );
  });

  it("reloads the cost and then the limits on refresh", async () => {
    if (footer?.kind !== "disclosure") throw new Error("No footer disclosure.");
    const calls: unknown[] = [];
    let current = account();
    const view = renderSlot(
      footer,
      { dismiss: vi.fn() },
      {
        rpc: {
          [spendReportMethod]: () =>
            report([current, { ...CAPPED, status: "error" }]),
          "account.refreshUsage": (input: unknown) => {
            calls.push(input);
            current = { ...current, limits: [limit(300, 0.6, null, 0)] };
            return { account: null };
          },
        },
      },
    );
    await waitFor(() => view.getByText("25%"));
    current = account({ spentUsd: 40 });
    const button = view.getByRole("button", {
      name: "Refresh cost and limits",
    });
    fireEvent.click(button);
    await waitFor(() => view.getByText("40%"));
    await waitFor(() => view.getByText("60%"));
    expect(calls).toEqual([{ accountId: FIRST }]);
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
  });

  it("says when an account has neither a cap nor known limits", async () => {
    const { view, hover } = await renderFooter([
      { ...SUBSCRIPTION, limits: [] },
    ]);
    view.getByText("No limits reported.");
    expect(await hover("Subscription")).toMatch(
      /^\$428\.00 if paid through the API, since Mon, Dec 21, 12:00\sAM MST$/u,
    );
  });
});

describe("weekly caps settings", () => {
  const section = app.settingsSections.find(({ id }) => id === "weekly-caps");

  async function renderSettings(
    options: {
      report?: SpendReport | (() => SpendReport);
      rpc?: Record<string, (input: unknown) => unknown>;
    } = {},
  ) {
    if (section === undefined) throw new Error("No settings section.");
    const calls: [string, unknown][] = [];
    const record = (method: string) => (input: unknown) => {
      calls.push([method, input]);
      return options.rpc?.[method]?.(input) ?? null;
    };
    const view = renderSlot(
      section,
      {},
      {
        rpc: {
          [spendReportMethod]: () =>
            typeof options.report === "function"
              ? options.report()
              : (options.report ?? report([account(), CAPPED])),
          "caps.setAccount": record("caps.setAccount"),
          "caps.setStages": record("caps.setStages"),
          "caps.setPolicy": record("caps.setPolicy"),
          "caps.bump": record("caps.bump"),
        },
      },
    );
    await waitFor(() => view.getByText("Claude caps and stages"));
    const type = (label: string, value: string) => {
      const input = view.getByLabelText(label);
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
      return input;
    };
    const press = (name: string) =>
      fireEvent.click(view.getByRole("button", { name }));
    return { view, calls, type, press };
  }

  const CAP_FIELD = "Weekly cap for First in US dollars";

  it("saves an amount, and removes the cap when the field is cleared", async () => {
    const { view, calls, type } = await renderSettings();
    type(CAP_FIELD, "40");
    await waitFor(() => expect(calls).toHaveLength(1));
    type(CAP_FIELD, "");
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls).toEqual([
      ["caps.setAccount", { accountId: FIRST, weeklyCapUsd: 40 }],
      ["caps.setAccount", { accountId: FIRST, weeklyCapUsd: null }],
    ]);
    view.getByText("2 of 5 requests ended before their final usage");
  });

  it("keeps an amount typed while the previous one is being saved", async () => {
    let finishSave = () => {};
    const { view, calls, type } = await renderSettings({
      rpc: {
        "caps.setAccount": () =>
          new Promise<null>((resolve) => {
            finishSave = () => resolve(null);
          }),
      },
    });
    const input = type(CAP_FIELD, "50");
    await waitFor(() => expect(calls).toHaveLength(1));
    fireEvent.change(input, { target: { value: "20" } });
    await act(async () => finishSave());
    expect(view.getByLabelText(CAP_FIELD)).toHaveProperty("value", "20");
    fireEvent.blur(input);
    await waitFor(() => expect(calls).toHaveLength(2));
  });

  it("saves the earlier amount again when it is restored during a save", async () => {
    let finishSave = () => {};
    const { calls, type } = await renderSettings({
      rpc: {
        "caps.setAccount": () =>
          new Promise<null>((resolve) => {
            finishSave = () => resolve(null);
          }),
      },
    });
    type(CAP_FIELD, "50");
    await waitFor(() => expect(calls).toHaveLength(1));
    type(CAP_FIELD, "100");
    await act(async () => finishSave());
    expect(calls.map(([, input]) => input)).toEqual([
      { accountId: FIRST, weeklyCapUsd: 50 },
      { accountId: FIRST, weeklyCapUsd: 100 },
    ]);
  });

  it("keeps a percentage that could not be saved", async () => {
    const { view, type } = await renderSettings({
      rpc: {
        "caps.setStages": () => {
          throw new Error("No connection.");
        },
      },
    });
    type("Percentage of stage 1", "63");
    await waitFor(() => view.getByText("No connection."));
    expect(view.getByLabelText("Percentage of stage 1")).toHaveProperty(
      "value",
      "63",
    );
  });

  it("keeps a typed percentage with its stage when the stages move", async () => {
    let current = report([account(), CAPPED]);
    const { view, calls, type, press } = await renderSettings({
      report: () => current,
    });
    type("Percentage of stage 1", "101");
    await waitFor(() => view.getByRole("alert"));
    const { stages } = current.routing[0]!;
    current = report([account(), CAPPED], {
      stages: [stages[1]!, stages[0]!],
    });
    press("Move stage 1 down");
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() =>
      expect(view.queryByLabelText("Percentage of stage 3")).toBeNull(),
    );
    const value = (index: number) =>
      view.getByLabelText(`Percentage of stage ${index}`).getAttribute("value");
    expect([value(1), value(2)]).toEqual(["75", "101"]);
  });

  it.each([
    [CAP_FIELD, "0"],
    ["Percentage of stage 1", "101"],
    ["Time zone of the week", "Mars/Base"],
  ])("refuses %s set to %s", async (label, value) => {
    const { view, calls, type } = await renderSettings();
    type(label, value);
    await waitFor(() => view.getByRole("alert"));
    expect(calls).toEqual([]);
  });

  it("shows where new conversations go, and what a bump adds", async () => {
    const { view } = await renderSettings({
      report: report([
        account({
          bumpUsd: 50,
          effectiveCapUsd: 150,
          bumps: [
            { at: Date.parse("2026-12-22T20:00:00Z"), usd: 50, note: "launch" },
          ],
        }),
        CAPPED,
      ]),
    });
    view.getByText("New conversations go to First: stage 1.");
    view.getByText(/Cap: \$25\.00 of \$150\.00, resets Mon, Dec 28/u);
    view.getByText(/Cap \$100\.00 \+ bumps \$50\.00 = \$150\.00 until Mon/u);
    view.getByText("+$50.00");
    view.getByText("launch");
  });

  it("adds a bump with a note, and shows why one is refused", async () => {
    let refuse = true;
    const { view, calls, press } = await renderSettings({
      rpc: {
        "caps.bump": () => {
          if (refuse) throw new Error("Too much.");
          return null;
        },
      },
    });
    press("Bump the cap of First");
    fireEvent.change(view.getByLabelText("Bump for First in US dollars"), {
      target: { value: "500" },
    });
    fireEvent.change(view.getByLabelText("Note for the bump of First"), {
      target: { value: " launch " },
    });
    press("Add bump");
    await waitFor(() => view.getByText("Too much."));
    refuse = false;
    press("Add bump");
    await waitFor(() =>
      expect(view.queryByLabelText("Bump for First in US dollars")).toBeNull(),
    );
    expect(calls[1]).toEqual([
      "caps.bump",
      { accountId: FIRST, usd: 500, note: "launch" },
    ]);
  });

  it("takes no other input while a bump is being saved", async () => {
    let finishSave = () => {};
    const { view, press } = await renderSettings({
      rpc: {
        "caps.bump": () =>
          new Promise<null>((resolve) => {
            finishSave = () => resolve(null);
          }),
      },
    });
    press("Bump the cap of First");
    const amount = view.getByLabelText("Bump for First in US dollars");
    fireEvent.change(amount, { target: { value: "10" } });
    press("Add bump");
    await waitFor(() => expect(amount.matches(":disabled")).toBe(true));
    await act(async () => finishSave());
    await waitFor(() => expect(amount.isConnected).toBe(false));
  });

  it("changes the percentage, the order and the accounts of the stages", async () => {
    const { calls, type, press } = await renderSettings();
    const saved = async (count: number) => {
      await waitFor(() => expect(calls).toHaveLength(count));
      return calls.at(-1)?.[1];
    };
    const stages = report([]).routing[0]!.stages;
    type("Percentage of stage 2", "60");
    expect(await saved(1)).toEqual({
      provider: "claude",
      stages: [stages[0], { ...stages[1], untilPercent: 60 }, stages[2]],
    });
    press("Move stage 2 up");
    expect(await saved(2)).toEqual({
      provider: "claude",
      stages: [stages[1], stages[0], stages[2]],
    });
    press("Remove Second in stage 2");
    expect(await saved(3)).toEqual({
      provider: "claude",
      stages: [stages[0], { ...stages[1], accountIds: [] }, stages[2]],
    });
    press("Add stage");
    expect(await saved(4)).toEqual({
      provider: "claude",
      stages: [...stages, { accountIds: [], untilPercent: null }],
    });
  });

  it("orders the accounts of one stage, and goes back to the default", async () => {
    const { calls, press } = await renderSettings({
      report: report([account(), CAPPED], {
        custom: true,
        stages: [{ accountIds: [FIRST, SECOND], untilPercent: 50 }],
      }),
    });
    press("Move Second in stage 1 up");
    await waitFor(() => expect(calls).toHaveLength(1));
    press("Use the default stages");
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map(([, input]) => input)).toEqual([
      {
        provider: "claude",
        stages: [{ accountIds: [SECOND, FIRST], untilPercent: 50 }],
      },
      { provider: "claude", stages: null },
    ]);
  });

  it("names the accounts that no stage uses", async () => {
    const { view } = await renderSettings({
      report: report([account(), CAPPED], {
        stages: [{ accountIds: [FIRST], untilPercent: null }],
      }),
    });
    view.getByText("In no stage, so used last: Second");
  });
});
