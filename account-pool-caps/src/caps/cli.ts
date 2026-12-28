import {
  cliCommand,
  PluginCliError,
  type PluginCliSpec,
} from "@get-bb/plugin-sdk";
import { providerSchema, type AccountSummary } from "../contracts.js";
import {
  MAX_STAGES,
  type AccountSpend,
  type ProviderRouting,
  type SpendReport,
  type Stage,
} from "./contract.js";
import { followsCapWeek, limitUses, mainSpend } from "./limits.js";
import type { Bump, SpendRow } from "./spend-store.js";
import { WEEKDAYS, isTimeZone } from "./week.js";
import type { WeeklyCaps } from "./weekly-caps.js";

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

const WEEKS_OPTION = {
  type: "integer",
  min: 1,
  max: 52,
  default: 1,
  placeholder: "n",
  description: "Weeks to show, counting this one",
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
  const { incompleteRequests, unpricedModels } = mainSpend(account);
  return [
    incompleteRequests > 0 ? `${incompleteRequests} without final usage` : null,
    unpricedModels.length > 0
      ? `no price for ${unpricedModels.join(", ")}`
      : null,
  ]
    .filter((note) => note !== null)
    .join("; ");
}

/** Each provider limit window, with the spend since that window started. */
function formatLimits(account: AccountSpend): string {
  return limitUses(account)
    .map(({ window, percent, resetAt, spend }) =>
      [
        `${window}=${percent}%`,
        ...(spend === null ? [] : [usd(spend.spentUsd)]),
        ...(resetAt === null
          ? []
          : [`resets ${new Date(resetAt).toISOString()}`]),
      ].join(" "),
    )
    .join("; ");
}

function usdOrDash(value: number | null): string {
  return value === null || value === 0 ? "-" : usd(value);
}

function formatRouting(
  routing: ProviderRouting,
  labels: ReadonlyMap<string, string>,
): string[] {
  const { provider, stages, next } = routing;
  const label = (id: string) => labels.get(id) ?? id;
  if (stages.length === 0)
    return [`${provider}: no stages, because no account has a cap`];
  const place =
    next === null
      ? "no account is ready"
      : `${label(next.accountId)} (${next.stage === null ? "no stage has room" : `stage ${next.stage + 1}`})`;
  return [
    `${provider}: next new conversation goes to ${place}`,
    ...stages.map(
      ({ accountIds, untilPercent }, index) =>
        `  ${index + 1}. ${accountIds.map(label).join(", ") || "no accounts"} until ${untilPercent === null ? "full" : `${untilPercent}%`}`,
    ),
  ];
}

function formatReport(report: SpendReport): string {
  const { policy } = report;
  return [
    `Cap week: ${new Date(report.weekStartsAt).toISOString()} to ${new Date(report.weekEndsAt).toISOString()}`,
    `timeZone: ${policy.timeZone}`,
    `weekStartsOn: ${policy.weekStartsOn}`,
    `pinnedConversations: ${policy.pinnedConversations}`,
    "",
    ...report.routing.flatMap((routing) =>
      formatRouting(
        routing,
        new Map(report.accounts.map((item) => [item.accountId, item.label])),
      ),
    ),
    "",
    [
      "ID",
      "Label",
      "Provider",
      "Spent",
      "Cap",
      "Bump",
      "Effective cap",
      "Capped",
      "Requests",
      "Provider limits",
      "Notes",
    ].join("\t"),
    ...report.accounts.map((account) =>
      [
        account.accountId,
        account.label,
        account.provider,
        followsCapWeek(account) ? usd(account.spentUsd) : "-",
        usdOrDash(account.weeklyCapUsd),
        usdOrDash(account.bumpUsd),
        usdOrDash(account.effectiveCapUsd),
        account.cappedUntil === null ? "-" : "yes",
        String(mainSpend(account).requests),
        formatLimits(account) || "-",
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

function formatBumps(
  bumps: readonly Bump[],
  labels: ReadonlyMap<string, string>,
): string {
  if (bumps.length === 0) return "No bumps recorded.";
  return [
    ["Time", "Account", "Amount", "Note"].join("\t"),
    ...bumps.map((bump) =>
      [
        new Date(bump.at).toISOString(),
        labels.get(bump.accountId) ?? bump.accountId,
        usd(bump.usd),
        bump.note ?? "-",
      ].join("\t"),
    ),
  ].join("\n");
}

/** `<id>[,<id>...][:<percent>]`, without a percent for "until full". */
function parseStage(text: string, known: ReadonlySet<string>): Stage {
  const [ids = "", percent, ...extra] = text.split(":");
  const accountIds = ids.split(",").filter((id) => id !== "");
  const unknown = accountIds.find((id) => !known.has(id));
  if (accountIds.length === 0 || unknown !== undefined)
    throw new PluginCliError(
      `${unknown ?? text} is not an account of that provider.`,
      { code: "invalid_value", hint: "bb pool account list" },
    );
  const untilPercent = percent === undefined ? null : Number(percent);
  if (
    extra.length > 0 ||
    (untilPercent !== null && !(untilPercent > 0 && untilPercent <= 100))
  )
    throw new PluginCliError(
      `The percent of ${text} must be above 0 and at most 100.`,
      { code: "invalid_value" },
    );
  return { accountIds, untilPercent };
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
  const requireAccount = async (id: string) => {
    if (!(await listAccounts()).some((account) => account.id === id))
      throw new PluginCliError(`No account has the id ${id}.`, {
        code: "invalid_value",
        hint: "bb pool account list",
      });
  };
  const labels = async () =>
    new Map((await listAccounts()).map(({ id, label }) => [id, label]));
  return {
    caps: cliCommand({
      summary:
        "Show each account's weekly cap and provider limits, with the spend in each",
      description: ESTIMATE_NOTE,
      options: { json: JSON_OPTION },
      run: (input) => showReport(input.options.json),
    }),
    "caps set": cliCommand({
      summary: "Set or remove one account's weekly cap",
      description: `An account at its cap takes no requests until the next week starts, and routing moves on. When every account of a provider is capped, its requests fail with a quota error until then.\n${ESTIMATE_NOTE}`,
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
        await requireAccount(id);
        const cap = input.options.off ? null : Number(input.options.usd);
        if (cap !== null && !(Number.isFinite(cap) && cap > 0))
          throw new PluginCliError("--usd must be a number above 0.", {
            code: "invalid_value",
          });
        await caps.setAccountCap(id, cap);
        return showReport(input.options.json);
      },
    }),
    "caps bump": cliCommand({
      summary: "Raise one account's cap until this week ends",
      description:
        "Adds an amount to the account's weekly cap for this week only. The cap itself does not change, and neither do the percentages of the stages. A negative amount (--usd=-100) takes back an earlier bump of this week.",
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
          description: "US dollars to add",
          required: true,
        },
        note: {
          type: "string",
          placeholder: "text",
          description: "Why, for the record",
        },
        json: JSON_OPTION,
      },
      run: async (input) => {
        const { id } = input.positionals;
        await requireAccount(id);
        const amount = Number(input.options.usd);
        if (!Number.isFinite(amount) || amount === 0)
          throw new PluginCliError("--usd must be a number other than 0.", {
            code: "invalid_value",
          });
        try {
          caps.bump(id, amount, input.options.note?.trim() ?? null);
        } catch (error) {
          throw new PluginCliError(
            error instanceof Error ? error.message : String(error),
            { code: "invalid_value" },
          );
        }
        return showReport(input.options.json);
      },
    }),
    "caps bumps": cliCommand({
      summary: "List the bumps with their time, amount and note",
      options: { weeks: WEEKS_OPTION, json: JSON_OPTION },
      run: async (input) => {
        const bumps = caps.bumpHistory(input.options.weeks);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? json({ bumps })
            : `${formatBumps(bumps, await labels())}\n`,
        };
      },
    }),
    "caps stages": cliCommand({
      summary: "Set which accounts new conversations use, and in which order",
      description: `New conversations and failovers go to the first account, stage by stage, that is below the percentage of its stage. The percentage counts the weekly cap without bumps, and every limit window of the provider. A stage without a percentage fills its accounts until the cap or the provider stops them. When no stage has room, any account that can still serve is used.\nExample: bb pool caps stages claude <a>:90 <b>,<c>:75 <a>`,
      positionals: [
        { name: "provider", description: "claude or codex", required: true },
        {
          name: "stage",
          description: "<id>[,<id>...][:<percent>], first stage first",
          variadic: true,
        },
      ],
      options: {
        default: {
          type: "boolean",
          description:
            "Go back to the default: capped accounts to 90%, the others to 75%, then capped accounts until full",
        },
        json: JSON_OPTION,
      },
      run: async (input) => {
        const provider = providerSchema.safeParse(input.positionals.provider);
        if (!provider.success)
          throw new PluginCliError("The provider must be claude or codex.", {
            code: "invalid_value",
          });
        const texts = input.positionals.stage ?? [];
        if ((texts.length === 0) !== (input.options.default === true))
          throw new PluginCliError("Give either the stages or --default.", {
            code: "invalid_value",
          });
        if (texts.length > MAX_STAGES)
          throw new PluginCliError(`Use at most ${MAX_STAGES} stages.`, {
            code: "invalid_value",
          });
        const known = new Set(
          (await listAccounts())
            .filter((account) => account.provider === provider.data)
            .map(({ id }) => id),
        );
        await caps.setStages(
          provider.data,
          input.options.default
            ? null
            : texts.map((text) => parseStage(text, known)),
        );
        return showReport(input.options.json);
      },
    }),
    "caps config": cliCommand({
      summary: "Change when the week starts and what capped conversations do",
      options: {
        "time-zone": {
          type: "string",
          placeholder: "zone",
          description:
            "IANA time zone of the week, such as America/Los_Angeles",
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
        weeks: WEEKS_OPTION,
        json: JSON_OPTION,
      },
      run: async (input) => {
        const rows = caps.history(input.options.weeks);
        if (input.options.json) return { exitCode: 0, stdout: json({ rows }) };
        return {
          exitCode: 0,
          stdout: `${formatHistory(rows, await labels())}\n`,
        };
      },
    }),
  };
}
