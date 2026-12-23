/**
 * Git state of a bb environment, from bb's own git plugin.
 *
 * bb serves git status and branches through the RPCs of its built-in `bb--git`
 * plugin, not through `sdk.environments`. The schemas hold only the fields the
 * safety rules read, so a field bb adds changes nothing. A reply that does not
 * parse throws, and the caller then treats the checkout as unknown.
 */
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const GIT_PLUGIN = "bb--git";

const checkoutSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("branch"), branchName: z.string(), headSha: z.string().nullable() }),
  z.object({ kind: z.literal("detached"), headSha: z.string().nullable() }),
  z.object({ kind: z.literal("unborn"), branchName: z.string().nullable() }),
  z.object({ kind: z.literal("unknown"), reason: z.string() }),
]);

const statusSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("available"),
    workspace: z.object({
      workingTree: z.object({ state: z.string() }),
      checkout: checkoutSchema,
      branch: z.object({ currentBranch: z.string().nullable() }).nullish(),
      mergeBase: z.object({ aheadCount: z.number().nullish(), hasCommittedUnmergedChanges: z.boolean().nullish() }).nullable(),
    }),
  }),
  z.object({ outcome: z.literal("not_applicable") }),
  z.object({ outcome: z.literal("unavailable"), failure: z.object({ message: z.string() }) }),
  z.object({ outcome: z.literal("failed"), message: z.string() }),
]);

export type GitStatus = z.infer<typeof statusSchema>;

/** The status of one environment's checkout. Throws when the reply leaves it out. */
export async function gitStatus(sdk: PluginBbSdk, environmentId: string): Promise<GitStatus> {
  const byId = await sdk.plugins.callRpc({
    pluginId: GIT_PLUGIN,
    method: "status",
    input: { keys: [environmentId] },
    outputSchema: z.record(z.string(), statusSchema),
  });
  const status = byId[environmentId];
  if (status === undefined) throw new Error(`bb returned no git status for ${environmentId}`);
  return status;
}

/** The remote branches whose names match the query. */
export async function remoteBranches(sdk: PluginBbSdk, environmentId: string, query: string): Promise<string[]> {
  const found = await sdk.plugins.callRpc({
    pluginId: GIT_PLUGIN,
    method: "branches",
    input: { environmentId, query, limit: 100 },
    outputSchema: z.object({ remoteBranches: z.array(z.string()) }),
  });
  return found.remoteBranches;
}
