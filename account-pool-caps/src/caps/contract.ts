import { z } from "zod";
import { accountSummarySchema, providerSchema } from "../contracts.js";
import { isTimeZone, WEEKDAYS } from "./week.js";

export const CAPS_CHANGED = "caps-changed";

/** Spend and caps for other plugins. Read only, and found by this name. */
export const spendReportMethod = "account-pool-caps.v1.spend";

export const MAX_STAGES = 10;

/** Accounts to fill in order, each until it used that much of its limits. */
export const stageSchema = z
  .object({
    accountIds: z.array(z.string().uuid()),
    /**
     * Percent of the weekly cap without bumps, and of every provider limit
     * window. Null fills the account until its cap or the provider stops it.
     */
    untilPercent: z.number().positive().max(100).nullable(),
  })
  .strict();

export type Stage = z.infer<typeof stageSchema>;

const stagesSchema = z.array(stageSchema).min(1).max(MAX_STAGES);

export const capsConfigSchema = z
  .object({
    timeZone: z
      .string()
      .refine(isTimeZone, "Must be an IANA time zone, such as America/Denver.")
      .default("America/Los_Angeles"),
    weekStartsOn: z.enum(WEEKDAYS).default("monday"),
    /**
     * What a conversation does when its account reaches the cap: `move` to the
     * next account at once, or `finish` on the account it started on.
     */
    pinnedConversations: z.enum(["move", "finish"]).default("finish"),
    weeklyCapsUsd: z
      .record(z.string().uuid(), z.number().positive())
      .default({}),
    /** A provider without an entry gets the stages of `defaultStages`. */
    stages: z
      .object({ claude: stagesSchema, codex: stagesSchema })
      .partial()
      .strict()
      .default({}),
  })
  .strict();

export type CapsConfig = z.infer<typeof capsConfigSchema>;

export const capsPolicySchema = capsConfigSchema.omit({
  weeklyCapsUsd: true,
  stages: true,
});
export type CapsPolicy = z.infer<typeof capsPolicySchema>;

export const policyInputSchema = z
  .object({
    timeZone: capsConfigSchema.shape.timeZone.unwrap().optional(),
    weekStartsOn: z.enum(WEEKDAYS).optional(),
    pinnedConversations: z.enum(["move", "finish"]).optional(),
  })
  .strict();

export type CapsPolicyInput = z.infer<typeof policyInputSchema>;

export const accountCapInputSchema = z
  .object({
    accountId: z.string().uuid(),
    weeklyCapUsd: z.number().positive().nullable(),
  })
  .strict();

export const stagesInputSchema = z
  .object({
    provider: providerSchema,
    /** Null goes back to the default stages. */
    stages: stagesSchema.nullable(),
  })
  .strict();

export const bumpInputSchema = z
  .object({
    accountId: z.string().uuid(),
    /** Below 0 takes back an earlier bump of this week. */
    usd: z.number().refine((usd) => usd !== 0, "Must not be 0."),
    note: z.string().trim().max(200).nullable(),
  })
  .strict();

const bumpSchema = z
  .object({ at: z.number(), usd: z.number(), note: z.string().nullable() })
  .strict();

const accountSpendSchema = z
  .object({
    accountId: z.string().uuid(),
    provider: providerSchema,
    label: z.string(),
    enabled: z.boolean(),
    active: z.boolean(),
    status: accountSummarySchema.shape.status,
    limits: z.array(
      z
        .object({
          windowMinutes: z.number().nullable(),
          utilization: z.number().nullable(),
        })
        .strict(),
    ),
    /** The cap that every week starts with. */
    weeklyCapUsd: z.number().nullable(),
    /** This week's bumps, oldest first, and their sum. */
    bumps: z.array(bumpSchema),
    bumpUsd: z.number(),
    /** What stops the account this week: the cap plus the bumps. */
    effectiveCapUsd: z.number().nullable(),
    spentUsd: z.number(),
    /** When the cap lifts, or null while the account is under its cap. */
    cappedUntil: z.number().nullable(),
    tokens: z
      .object({
        input: z.number(),
        cacheRead: z.number(),
        cacheWrite: z.number(),
        output: z.number(),
      })
      .strict(),
    requests: z.number(),
    /** Responses that ended before their final usage; spend may be low. */
    incompleteRequests: z.number(),
    /** Models without a list price, counted at the highest price instead. */
    unpricedModels: z.array(z.string()),
  })
  .strict();

export type AccountSpend = z.infer<typeof accountSpendSchema>;

const providerRoutingSchema = z
  .object({
    provider: providerSchema,
    /** Empty when the pooler's own account selection applies. */
    stages: z.array(stageSchema),
    custom: z.boolean(),
    /** Where the next new conversation goes. Stage null: no stage has room. */
    next: z
      .object({ accountId: z.string(), stage: z.number().nullable() })
      .strict()
      .nullable(),
  })
  .strict();

export type ProviderRouting = z.infer<typeof providerRoutingSchema>;

export const spendReportSchema = z
  .object({
    weekStartsAt: z.number(),
    weekEndsAt: z.number(),
    policy: capsPolicySchema,
    routing: z.array(providerRoutingSchema),
    accounts: z.array(accountSpendSchema),
  })
  .strict();

export type SpendReport = z.infer<typeof spendReportSchema>;
