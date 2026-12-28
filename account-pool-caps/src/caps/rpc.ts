import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  accountCapInputSchema,
  bumpInputSchema,
  capsPolicySchema,
  pickInputSchema,
  pickOptionsInputSchema,
  pickOptionsSchema,
  policyInputSchema,
  spendReportMethod,
  spendReportSchema,
  stagesInputSchema,
} from "./contract.js";

// The UI takes only types from this file. A Git install builds the UI without
// the SDK package, so a value imported from here fails that build.

export const spendRpcContract = defineRpcContract({
  [spendReportMethod]: { input: z.null(), output: spendReportSchema },
});

export const capsRpcContract = defineRpcContract({
  "caps.setAccount": { input: accountCapInputSchema, output: z.null() },
  "caps.bump": { input: bumpInputSchema, output: z.null() },
  "caps.setStages": { input: stagesInputSchema, output: z.null() },
  "caps.setPolicy": { input: policyInputSchema, output: capsPolicySchema },
});

export const picksRpcContract = defineRpcContract({
  "picks.options": {
    input: pickOptionsInputSchema,
    output: pickOptionsSchema.nullable(),
  },
  "picks.set": { input: pickInputSchema, output: z.null() },
});
