// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  spendReportMethod,
  type AccountSpend,
  type SpendReport,
} from "./contract.js";

const app = await loadPluginApp(() => import("../../app"));
afterEach(() => cleanup());

function account(overrides: Partial<AccountSpend> = {}): AccountSpend {
  return {
    accountId: "11111111-1111-4111-8111-111111111111",
    provider: "claude",
    label: "First",
    enabled: true,
    active: true,
    status: "ready",
    limits: [{ windowMinutes: 300, utilization: 0.21 }],
    weeklyCapUsd: 100,
    spentUsd: 25,
    cappedUntil: null,
    tokens: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 },
    requests: 5,
    incompleteRequests: 0,
    unpricedModels: [],
    ...overrides,
  };
}

function report(accounts: AccountSpend[]): SpendReport {
  return {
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
  accountId: "22222222-2222-4222-8222-222222222222",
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

  it("shows spend, caps and limits of the enabled accounts", async () => {
    if (footer?.kind !== "disclosure") throw new Error("No footer disclosure.");
    const view = renderSlot(
      footer,
      { dismiss: vi.fn() },
      {
        rpc: {
          [spendReportMethod]: () =>
            report([
              account(),
              CAPPED,
              account({ accountId: "3", label: "Off", enabled: false }),
            ]),
        },
      },
    );
    await waitFor(() => view.getByText("$25.00 of $100.00"));
    view.getByText("Active");
    view.getByText("5h 21%");
    view.getByText("$101.50 of $100.00");
    view.getByText("Weekly cap reached");
    expect(view.queryByText("Off")).toBeNull();
    view.getByText(/The week ends Mon,? 12:00\sAM/u);
    expect(
      view
        .getByRole("progressbar", { name: "Second weekly cap" })
        .getAttribute("aria-valuenow"),
    ).toBe("100");
  });
});

describe("weekly caps settings", () => {
  const section = app.settingsSections.find(({ id }) => id === "weekly-caps");

  function renderSettings(
    setAccount = vi.fn((_input: unknown): null | Promise<null> => null),
  ) {
    if (section === undefined) throw new Error("No settings section.");
    const view = renderSlot(
      section,
      {},
      {
        rpc: {
          [spendReportMethod]: () => report([account(), CAPPED]),
          "caps.setAccount": setAccount,
        },
      },
    );
    return { view, setAccount };
  }

  it("saves an amount, and removes the cap when the field is cleared", async () => {
    const { view, setAccount } = renderSettings();
    const input = await waitFor(() =>
      view.getByLabelText("Weekly cap for First in US dollars"),
    );
    fireEvent.change(input, { target: { value: "40" } });
    fireEvent.blur(input);
    await waitFor(() => expect(setAccount).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    await waitFor(() => expect(setAccount).toHaveBeenCalledTimes(2));
    expect(setAccount.mock.calls.map(([input]) => input)).toEqual([
      { accountId: account().accountId, weeklyCapUsd: 40 },
      { accountId: account().accountId, weeklyCapUsd: null },
    ]);
    view.getByText("2 of 5 requests ended before their final usage");
  });

  it("keeps an amount typed while the previous one is being saved", async () => {
    let finishSave = () => {};
    const { view, setAccount } = renderSettings(
      vi.fn(
        () =>
          new Promise<null>((resolve) => {
            finishSave = () => resolve(null);
          }),
      ),
    );
    const input = await waitFor(() =>
      view.getByLabelText("Weekly cap for First in US dollars"),
    );
    fireEvent.change(input, { target: { value: "50" } });
    fireEvent.blur(input);
    await waitFor(() => expect(setAccount).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "20" } });
    await act(async () => finishSave());
    expect(input).toHaveProperty("value", "20");
    fireEvent.blur(input);
    await waitFor(() => expect(setAccount).toHaveBeenCalledTimes(2));
  });

  it("rejects an amount that is not above zero", async () => {
    const { view, setAccount } = renderSettings();
    const input = await waitFor(() =>
      view.getByLabelText("Weekly cap for First in US dollars"),
    );
    fireEvent.change(input, { target: { value: "0" } });
    fireEvent.blur(input);
    await waitFor(() => view.getByRole("alert"));
    expect(setAccount).not.toHaveBeenCalled();
  });
});
