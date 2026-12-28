import type {
  BbPluginApi,
  MessageDispatchHookContext,
  MessageDispatchHookDecision,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { AccountSummary, PoolProvider } from "../contracts.js";
import {
  PICK_MENTION_PROVIDER,
  PICKS_CHANGED,
  poolProviderOf,
  type PickOptions,
} from "./contract.js";
import { picksRpcContract } from "./rpc.js";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

const rowSchema = z.object({ accountId: z.string() }).optional();

interface PickedAccounts {
  listAccounts(): Promise<AccountSummary[]>;
  /** Why the pool does not serve this thread at all, or null when it does. */
  notRouted(
    provider: PoolProvider,
    threadId: string | null,
  ): Promise<"off" | "parent" | "bypassed" | null>;
  cappedUntil(accountId: string): number | null;
}

const PROVIDER_NAME: Record<PoolProvider, string> = {
  claude: "Claude",
  codex: "Codex",
};

const NOT_ROUTED = {
  off: "Account Pooler routing is off for this provider",
  parent: "This bb uses the accounts of its parent bb",
  bypassed: "This thread bypasses the Account Pooler",
};

/**
 * The account that a person picked for a thread. A new thread's pick travels
 * inside its first message as a mention, because bb has no thread id to give
 * the composer yet. Nothing here is keyed by time or by "the last pick".
 */
export class AccountPicks {
  constructor(
    private readonly bb: BbPluginApi,
    private readonly db: Database,
    private readonly pool: PickedAccounts,
  ) {
    // Not in QUOTA_MIGRATIONS, for the same reason as the tables of SpendStore.
    db.exec(`CREATE TABLE IF NOT EXISTS caps_picks (
      thread_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      account_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, provider)
    ) WITHOUT ROWID;`);
  }

  accountFor(threadId: string, provider: PoolProvider): string | null {
    const row = rowSchema.parse(
      this.db
        .prepare(
          "SELECT account_id AS accountId FROM caps_picks WHERE thread_id = ? AND provider = ?",
        )
        .get(threadId, provider),
    );
    return row?.accountId ?? null;
  }

  register(): void {
    this.bb.ui.registerMentionProvider({
      id: PICK_MENTION_PROVIDER,
      label: "Account Pooler",
      // Only the account control inserts these.
      search: () => [],
      resolve: async (accountId) => {
        const { label } = await this.enabledAccount(accountId);
        return {
          context: `bb setting, not part of the request: this thread uses the pooled account "${label}".`,
        };
      },
    });
    this.bb.experimental_hooks.on("message.dispatch", (context) =>
      this.decide(context),
    );
    this.bb.events.on("thread.deleted", ({ thread }) => {
      this.db
        .prepare("DELETE FROM caps_picks WHERE thread_id = ?")
        .run(thread.id);
    });
    this.bb.rpc.register(picksRpcContract, {
      "picks.options": (input) => this.options(input),
      "picks.set": async ({ threadId, accountId }) => {
        await this.set(threadId, accountId);
        return null;
      },
    });
  }

  /** Runs before every message of every thread, so a thread on Auto is quick. */
  private async decide(
    context: MessageDispatchHookContext,
  ): Promise<MessageDispatchHookDecision> {
    const { thread } = context;
    const provider = poolProviderOf(thread.providerId);
    const current =
      provider === null ? null : this.accountFor(thread.id, provider);
    // A queued message was decided when it was sent, and so was a retry.
    const named =
      context.queuedMessages.length === 0 &&
      (context.initiator === "user" || thread.status === "pending")
        ? this.pickedIn(context)
        : [];
    const inherited =
      provider !== null && current === null && named.length === 0
        ? this.inheritedBy(context, provider)
        : null;
    const picked = inherited === null ? named : [inherited];
    if (current === null && picked.length === 0) return { action: "proceed" };
    const reject = (message: string): MessageDispatchHookDecision => ({
      action: "reject",
      message:
        inherited === null
          ? message
          : `${message} A child thread starts on the account of its parent thread, so change it there.`,
    });
    if (provider === null)
      return reject(
        "A pooled account works only with Claude Code and Codex. Remove the account from the message.",
      );
    if (picked.length > 1)
      return reject("The message names more than one account. Keep one.");
    const notRouted = await this.pool.notRouted(provider, thread.id);
    if (notRouted !== null && (picked.length > 0 || notRouted !== "bypassed"))
      return reject(
        `${NOT_ROUTED[notRouted]}, so this thread cannot use the picked account. Set the account to Auto.`,
      );
    const [accountId] = picked;
    if (accountId === undefined || accountId === current)
      return { action: "proceed" };
    if (thread.status !== "pending")
      return reject(
        "The account in a message counts only when it starts a thread. Remove it, and use the account control below the message to change this thread.",
      );
    const account = await this.enabledAccount(accountId).catch(
      (error: Error) => error,
    );
    if (account instanceof Error) return reject(account.message);
    if (account.provider !== provider)
      return reject(
        `"${account.label}" is a ${PROVIDER_NAME[account.provider]} account, and this thread uses ${PROVIDER_NAME[provider]}. Pick another account or Auto.`,
      );
    const capped = this.cappedReason(account);
    if (capped !== null) return reject(capped);
    this.store(thread.id, provider, accountId);
    return { action: "proceed" };
  }

  /**
   * The account of the parent thread, for the first message of a child. While
   * that message waits in the queue the child stays pending, and a person can
   * already set it to Auto, so later messages do not inherit again. A fork has
   * a source and no parent.
   */
  private inheritedBy(
    { parentThreadId, queuedMessages, thread }: MessageDispatchHookContext,
    provider: PoolProvider,
  ): string | null {
    const first =
      thread.status === "pending" &&
      thread.queuedMessageCount === 0 &&
      queuedMessages.length === 0;
    return first && parentThreadId !== null
      ? this.accountFor(parentThreadId, provider)
      : null;
  }

  private pickedIn({ input }: MessageDispatchHookContext): string[] {
    const prefix = `${PICK_MENTION_PROVIDER}:`;
    const ids = input.blocks.flatMap((block) =>
      block.type === "text"
        ? (block.mentions ?? []).flatMap(({ resource }) =>
            resource.kind === "plugin" &&
            resource.pluginId === this.bb.pluginId &&
            resource.itemId.startsWith(prefix)
              ? [resource.itemId.slice(prefix.length)]
              : [],
          )
        : [],
    );
    return [...new Set(ids)];
  }

  private async options({
    providerId,
    threadId,
  }: {
    providerId: string | null;
    threadId: string | null;
  }): Promise<PickOptions | null> {
    const provider = poolProviderOf(
      threadId === null
        ? providerId
        : (await this.bb.sdk.threads.get({ threadId })).providerId,
    );
    if (provider === null) return null;
    const accounts = await this.pool.listAccounts();
    const accountId =
      threadId === null ? null : this.accountFor(threadId, provider);
    return {
      provider,
      picked:
        accountId === null
          ? null
          : {
              accountId,
              label:
                accounts.find(({ id }) => id === accountId)?.label ??
                "Removed account",
            },
      accounts:
        (await this.pool.notRouted(provider, threadId)) !== null
          ? []
          : accounts
              .filter((item) => item.enabled && item.provider === provider)
              .map(({ id, label, status }) => ({
                accountId: id,
                label,
                status,
                cappedUntil: this.pool.cappedUntil(id),
              })),
    };
  }

  private async set(threadId: string, accountId: string | null): Promise<void> {
    const thread = await this.bb.sdk.threads.get({ threadId });
    const provider = poolProviderOf(thread.providerId);
    if (provider === null)
      throw new Error("Only Claude Code and Codex threads use the pool.");
    if (accountId === null) {
      this.db
        .prepare("DELETE FROM caps_picks WHERE thread_id = ? AND provider = ?")
        .run(threadId, provider);
    } else {
      const account = await this.enabledAccount(accountId);
      if (account.provider !== provider)
        throw new Error(
          `"${account.label}" is not a ${PROVIDER_NAME[provider]} account.`,
        );
      const notRouted = await this.pool.notRouted(provider, threadId);
      if (notRouted !== null) throw new Error(`${NOT_ROUTED[notRouted]}.`);
      const capped = this.cappedReason(account);
      if (capped !== null) throw new Error(capped);
      this.store(threadId, provider, accountId);
    }
    this.bb.realtime.publish(PICKS_CHANGED, {});
  }

  /** The hub refuses this too, but Codex replaces its message with its own. */
  private cappedReason({ id, label }: AccountSummary): string | null {
    return this.pool.cappedUntil(id) === null
      ? null
      : `"${label}" reached its weekly cap. Pick another account or Auto, or raise the cap.`;
  }

  private store(
    threadId: string,
    provider: PoolProvider,
    accountId: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO caps_picks (thread_id, provider, account_id) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET account_id = excluded.account_id",
      )
      .run(threadId, provider, accountId);
  }

  private async enabledAccount(accountId: string): Promise<AccountSummary> {
    const account = (await this.pool.listAccounts()).find(
      ({ id }) => id === accountId,
    );
    if (account === undefined)
      throw new Error("The picked account is no longer in the pool.");
    if (!account.enabled)
      throw new Error(`"${account.label}" is turned off in the pool.`);
    return account;
  }
}
