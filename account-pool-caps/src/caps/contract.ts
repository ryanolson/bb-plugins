import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { accountSummarySchema, providerSchema } from "../contracts.js";
import { isTimeZone, WEEKDAYS } from "./week.js";

export const CAPS_CHANGED = "caps-changed";

/** Spend and caps for other plugins. Read only, and found by this name. */
export const spendReportMethod = "account-pool-caps.v1.spend";

export const capsConfigSchema = z
  .object({
    timeZone: z
      .string()
      .refine(isTimeZone, "Must be an IANA time zone, such as America/Denver.")
      .default("America/Denver"),
    weekStartsOn: z.enum(WEEKDAYS).default("monday"),
    /**
     * What a conversation does when its account reaches the cap: `move` to the
     * next account at once, or `finish` on the account it started on.
     */
    pinnedConversations: z.enum(["move", "finish"]).default("move"),
    weeklyCapsUsd: z
      .record(z.string().uuid(), z.number().positive())
      .default({}),
  })
  .strict();

export type CapsConfig = z.infer<typeof capsConfigSchema>;

export const capsPolicySchema = capsConfigSchema.omit({ weeklyCapsUsd: true });
export type CapsPolicy = z.infer<typeof capsPolicySchema>;

const policyInputSchema = z
  .object({
    timeZone: capsConfigSchema.shape.timeZone.unwrap().optional(),
    weekStartsOn: z.enum(WEEKDAYS).optional(),
    pinnedConversations: z.enum(["move", "finish"]).optional(),
  })
  .strict();

export type CapsPolicyInput = z.infer<typeof policyInputSchema>;

const accountCapInputSchema = z
  .object({
    accountId: z.string().uuid(),
    weeklyCapUsd: z.number().positive().nullable(),
  })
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
    weeklyCapUsd: z.number().nullable(),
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

export const spendReportSchema = z
  .object({
    weekStartsAt: z.number(),
    weekEndsAt: z.number(),
    policy: capsPolicySchema,
    accounts: z.array(accountSpendSchema),
  })
  .strict();

export type SpendReport = z.infer<typeof spendReportSchema>;

export const spendRpcContract = defineRpcContract({
  [spendReportMethod]: { input: z.null(), output: spendReportSchema },
});

export const capsRpcContract = defineRpcContract({
  "caps.setAccount": { input: accountCapInputSchema, output: z.null() },
  "caps.setPolicy": { input: policyInputSchema, output: capsPolicySchema },
});
