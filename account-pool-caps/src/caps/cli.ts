import {
  cliCommand,
  PluginCliError,
  type PluginCliSpec,
} from "@get-bb/plugin-sdk";
import type { AccountSummary } from "../contracts.js";
import type { AccountSpend, SpendReport } from "./contract.js";
import type { SpendRow } from "./spend-store.js";
import { WEEKDAYS, isTimeZone } from "./week.js";
import type { WeeklyCaps } from "./weekly-caps.js";

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

const ESTIMATE_NOTE =
  "Spend is an estimate: recorded tokens at API list prices. A request that is already running can pass the cap.";

function json(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function accountNotes(account: AccountSpend): string {
  return [
    account.incompleteRequests > 0
      ? `${account.incompleteRequests} without final usage`
      : null,
    account.unpricedModels.length > 0
      ? `no price for ${account.unpricedModels.join(", ")}`
      : null,
  ]
    .filter((note) => note !== null)
    .join("; ");
}

function formatReport(report: SpendReport): string {
  const { policy } = report;
  return [
    `Week: ${new Date(report.weekStartsAt).toISOString()} to ${new Date(report.weekEndsAt).toISOString()}`,
    `timeZone: ${policy.timeZone}`,
    `weekStartsOn: ${policy.weekStartsOn}`,
    `pinnedConversations: ${policy.pinnedConversations}`,
    "",
    [
      "ID",
      "Label",
      "Provider",
      "Spent",
      "Cap",
      "Capped",
      "Requests",
      "Notes",
    ].join("\t"),
    ...report.accounts.map((account) =>
      [
        account.accountId,
        account.label,
        account.provider,
        usd(account.spentUsd),
        account.weeklyCapUsd === null ? "-" : usd(account.weeklyCapUsd),
        account.cappedUntil === null ? "-" : "yes",
        String(account.requests),
        accountNotes(account) || "-",
      ].join("\t"),
    ),
  ].join("\n");
}

function formatHistory(
  rows: readonly SpendRow[],
  labels: ReadonlyMap<string, string>,
): string {
  if (rows.length === 0) return "No usage recorded.";
  return [
    [
      "Day",
      "Account",
      "Model",
      "Rate",
      "Input",
      "Cache read",
      "Cache write",
      "Output",
      "Requests",
      "Spent",
    ].join("\t"),
    ...rows.map((row) =>
      [
        row.day,
        labels.get(row.accountId) ?? row.accountId,
        row.priced ? row.model : `${row.model} (no price)`,
        row.rate,
        String(row.tokens.input),
        String(row.tokens.cacheRead),
        String(row.tokens.cacheWriteShort + row.tokens.cacheWriteLong),
        String(row.tokens.output),
        String(row.requests),
        usd(row.usd),
      ].join("\t"),
    ),
  ].join("\n");
}

export function capsCommands(
  caps: WeeklyCaps,
  listAccounts: () => Promise<AccountSummary[]>,
): PluginCliSpec["commands"] {
  const showReport = async (asJson: boolean) => {
    const report = caps.report(await listAccounts());
    return {
      exitCode: 0,
      stdout: asJson ? json(report) : `${formatReport(report)}\n`,
    };
  };
  return {
    caps: cliCommand({
      summary: "Show each account's spend this week and its weekly cap",
      description: ESTIMATE_NOTE,
      options: { json: JSON_OPTION },
      run: (input) => showReport(input.options.json),
    }),
    "caps set": cliCommand({
      summary: "Set or remove one account's weekly cap",
      description: `An account at its cap takes no requests until the next week starts, and routing moves to the next account. When every account of a provider is capped, its requests fail with a quota error until then.\n${ESTIMATE_NOTE}`,
      positionals: [
        {
          name: "id",
          description: "Account UUID from `bb pool account list`",
          required: true,
        },
      ],
      options: {
        usd: {
          type: "string",
          placeholder: "amount",
          description: "Weekly cap in US dollars, above 0",
        },
        off: { type: "boolean", description: "Remove the cap" },
        json: JSON_OPTION,
      },
      constraints: [{ kind: "exactly-one", options: ["usd", "off"] }],
      run: async (input) => {
        const { id } = input.positionals;
        if (!(await listAccounts()).some((account) => account.id === id))
          throw new PluginCliError(`No account has the id ${id}.`, {
            code: "invalid_value",
            hint: "bb pool account list",
          });
        const cap = input.options.off ? null : Number(input.options.usd);
        if (cap !== null && !(Number.isFinite(cap) && cap > 0))
          throw new PluginCliError("--usd must be a number above 0.", {
            code: "invalid_value",
          });
        await caps.setAccountCap(id, cap);
        return showReport(input.options.json);
      },
    }),
    "caps config": cliCommand({
      summary: "Change when the week starts and what capped conversations do",
      options: {
        "time-zone": {
          type: "string",
          placeholder: "zone",
          description: "IANA time zone of the week, such as America/Denver",
        },
        "week-starts-on": {
          type: "enum",
          values: WEEKDAYS,
          description: "First day of the week; it starts at 00:00",
        },
        "pinned-conversations": {
          type: "enum",
          values: ["move", "finish"],
          description:
            "move: a conversation leaves a capped account at once. finish: it stays until it is idle for 65 minutes, and only other conversations avoid the account",
        },
        json: JSON_OPTION,
      },
      constraints: [
        {
          kind: "at-least-one",
          options: ["time-zone", "week-starts-on", "pinned-conversations"],
        },
      ],
      run: async (input) => {
        const timeZone = input.options["time-zone"];
        const weekStartsOn = input.options["week-starts-on"];
        const pinnedConversations = input.options["pinned-conversations"];
        if (timeZone !== undefined && !isTimeZone(timeZone))
          throw new PluginCliError(`${timeZone} is not an IANA time zone.`, {
            code: "invalid_value",
          });
        await caps.setPolicy({
          ...(timeZone === undefined ? {} : { timeZone }),
          ...(weekStartsOn === undefined ? {} : { weekStartsOn }),
          ...(pinnedConversations === undefined ? {} : { pinnedConversations }),
        });
        return showReport(input.options.json);
      },
    }),
    spend: cliCommand({
      summary: "Show recorded tokens per day, account, and model",
      description: ESTIMATE_NOTE,
      options: {
        weeks: {
          type: "integer",
          min: 1,
          max: 52,
          default: 1,
          placeholder: "n",
          description: "Weeks to show, counting this one",
        },
        json: JSON_OPTION,
      },
      run: async (input) => {
        const rows = caps.history(input.options.weeks);
        if (input.options.json) return { exitCode: 0, stdout: json({ rows }) };
        const labels = new Map(
          (await listAccounts()).map(({ id, label }) => [id, label]),
        );
        return { exitCode: 0, stdout: `${formatHistory(rows, labels)}\n` };
      },
    }),
  };
}
