// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComposerMention } from "@get-bb/plugin-sdk/app";
import { commandFirst, withoutPicks } from "./account-picker.js";
import type { PickOptions } from "./contract.js";

const app = await loadPluginApp(() => import("../../app"));
afterEach(() => cleanup());

const NV = "11111111-1111-4111-8111-111111111111";
const ULTRA = "22222222-2222-4222-8222-222222222222";

const OPTIONS: PickOptions = {
  provider: "claude",
  accounts: [
    { accountId: NV, label: "NV Claude", status: "ready", cappedUntil: null },
    {
      accountId: ULTRA,
      label: "Claude Ultra",
      status: "exhausted",
      cappedUntil: 1,
    },
  ],
  picked: null,
};

function pill(id: string, label: string, from: number): ComposerMention {
  return {
    kind: "plugin",
    pluginId: "account-pool-caps",
    provider: "account",
    id,
    label,
    from,
    to: from + label.length + 1,
  };
}

function render(
  options: PickOptions | null,
  composer: {
    text?: string;
    mentions?: ComposerMention[];
    threadId?: string;
    providerId?: string;
  } = {},
) {
  const customization = app.composerCustomizations.find(
    ({ id }) => id === "account",
  );
  const action = customization?.actions?.[0];
  if (action === undefined) throw new Error("No account control.");
  const calls: unknown[] = [];
  let current = options;
  const view = renderSlot(
    action,
    {},
    {
      pluginId: "account-pool-caps",
      composer: {
        text: composer.text ?? "",
        mentions: composer.mentions ?? [],
        selection: { providerId: composer.providerId ?? "claude-code" },
        scope:
          composer.threadId === undefined
            ? { kind: "new-thread", projectId: null }
            : {
                kind: "thread",
                threadId: composer.threadId,
                projectId: "proj_one",
                environmentId: null,
              },
      },
      rpc: {
        "picks.options": () => current,
        "picks.set": (input: unknown) => {
          calls.push(input);
          const { accountId } = input as { accountId: string | null };
          const account = current?.accounts.find(
            (item) => item.accountId === accountId,
          );
          if (current !== null)
            current = { ...current, picked: account ?? null };
          return null;
        },
      },
    },
  );
  const open = async (name: string) => {
    const trigger = await waitFor(() =>
      view.getByRole("button", { name: `Account: ${name}` }),
    );
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    await waitFor(() => view.getAllByRole("menuitem"));
  };
  return { view, calls, open };
}

describe("account control on the New thread screen", () => {
  it("puts the pick at the end of the message, and Auto takes it out", async () => {
    const { view, calls, open } = render(OPTIONS, { text: "/review this" });
    await open("Auto");
    expect(
      view.getAllByRole("menuitem").map(({ textContent }) => textContent),
    ).toEqual([
      "AutoFollow the stages",
      "NV Claude",
      "Claude UltraWeekly cap reached",
    ]);
    fireEvent.click(view.getByRole("menuitem", { name: "NV Claude" }));
    await waitFor(() => view.getByRole("button", { name: "Account: NV Claude" }));
    expect(view.composer.draft.text).toMatch(/^\/review this .*NV Claude/u);
    expect(view.composer.draft.mentions).toMatchObject([
      { provider: "account", id: NV },
    ]);
    await open("NV Claude");
    fireEvent.click(view.getByRole("menuitem", { name: /^Auto/u }));
    await waitFor(() => view.getByRole("button", { name: "Account: Auto" }));
    expect(view.composer.draft.mentions).toEqual([]);
    expect(view.composer.draft.text.trim()).toBe("/review this");
    expect(calls).toEqual([]);
  });

  it("replaces an earlier pick", async () => {
    const { view, open } = render(OPTIONS, {
      text: "@NV Claude",
      mentions: [pill(NV, "NV Claude", 0)],
    });
    await open("NV Claude");
    fireEvent.click(view.getByRole("menuitem", { name: /^Claude Ultra/u }));
    await waitFor(() =>
      view.getByRole("button", { name: "Account: Claude Ultra" }),
    );
    expect(view.composer.draft.mentions).toMatchObject([{ id: ULTRA }]);
  });

  it.each([
    ["another agent", null, "pi"],
    [
      "one account",
      { ...OPTIONS, accounts: OPTIONS.accounts.slice(0, 1) },
      "claude-code",
    ],
    ["a provider change that has not loaded", OPTIONS, "codex"],
  ])("is hidden for %s", async (_name, options, providerId) => {
    const { view } = render(options, { providerId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(view.queryByRole("button")).toBeNull();
  });
});

describe("account control on a thread", () => {
  it("warns before it moves the conversation, and goes back to Auto at once", async () => {
    const { view, calls, open } = render(OPTIONS, { threadId: "thr_one" });
    await open("Auto");
    fireEvent.click(view.getByRole("menuitem", { name: "NV Claude" }));
    await waitFor(() => view.getByText(/lose its earlier reasoning/u));
    expect(calls).toEqual([]);
    fireEvent.click(view.getByRole("button", { name: "Move" }));
    await waitFor(() => view.getByRole("button", { name: "Account: NV Claude" }));
    await open("NV Claude");
    fireEvent.click(view.getByRole("menuitem", { name: /^Auto/u }));
    await waitFor(() => view.getByRole("button", { name: "Account: Auto" }));
    expect(calls).toEqual([
      { threadId: "thr_one", accountId: NV },
      { threadId: "thr_one", accountId: null },
    ]);
    expect(view.composer.draft.mentions).toEqual([]);
  });
});

describe("withoutPicks", () => {
  it("cuts the picks and keeps the other mentions in place", () => {
    const file = {
      kind: "path" as const,
      path: "a.ts",
      source: "workspace" as const,
      entryKind: "file" as const,
      label: "a.ts",
    };
    expect(
      withoutPicks({
        text: "@NV see @a.ts now @NV",
        mentions: [
          pill(NV, "NV", 0),
          { ...file, from: 8, to: 13 },
          pill(NV, "NV", 18),
        ],
      }),
    ).toEqual({
      text: "see @a.ts now",
      mentions: [{ ...file, from: 4, to: 9 }],
    });
  });
});

describe("commandFirst", () => {
  it("puts the pick after a complete slash command only", () => {
    const draft = (text: string) => ({ text, mentions: [pill(NV, "NV", 0)] });
    expect(commandFirst(draft("@NV /review "))).toEqual({
      text: "/review @NV ",
      mentions: [{ ...pill(NV, "NV", 0), from: 8, to: 11 }],
    });
    expect(commandFirst(draft("@NV /rev"))).toBeNull();
    expect(commandFirst(draft("@NV fix a/b "))).toBeNull();
  });
});
