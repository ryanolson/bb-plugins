# bb-plugin-account-pool-caps

bb's built-in Account Pooler, with these additions: it counts the tokens each pooled account spends, it enforces a weekly cap per account, it sends new conversations through ordered stages of accounts, it lets you pick the account of a thread, and it shows all of that in its settings and in the sidebar footer. [PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md) describes the pooler itself.

To replace a running built-in pooler, follow [RUNBOOK.md](RUNBOOK.md). Do not install this plugin next to it without reading the first section.

## Stages

New conversations and failovers go through ordered stages, per provider. A stage is a list of accounts and a percentage. The pooler takes the first account, stage by stage, that is below the percentage of its stage.

As soon as one account of a provider has a weekly cap, that provider gets these stages. A cap on a subscription moves it to stages 1 and 3 as well, so save your own stages first if you want it elsewhere.

1. Accounts with a cap, until 90% of the cap.
2. The other accounts, until 75% of any provider limit window.
3. Accounts with a cap, until full: the cap plus this week's bumps.

- The percentage counts the cap without bumps, so a bump does not delay stage 2. An account with a cap and provider limits stops at whichever comes first.
- When no stage has room, any account that can still serve is used, until its provider refuses it or its cap stops it. Accounts in no stage come last.
- A running conversation stays on its account past the percentage, and so do its subagents.
- A limit for one model family moves only the requests for that family, so they can go to another account than the one the settings show as next.
- Stages replace the pooler's account selection and switch threshold. A provider without a cap and without saved stages routes as upstream does.

Edit the stages in the plugin's settings, or with `bb pool caps stages`. Saved stages name accounts, so an account you add later is in none of them until you add it.

## Pick an account for a thread

The message box has an account control for Claude Code and Codex. **Auto** is the default and routes through the stages. The other choices are the enabled accounts of the thread's provider. The control is hidden when the provider has fewer than two accounts, when its routing is off, and in a bypassed thread.

- A picked account ignores the order and the percentages of the stages. It still obeys its weekly cap, and its spend is counted.
- When the picked account cannot serve, the request fails with the reason. The pooler never uses another account instead. If the account is already at its cap, bb does not start the thread and keeps your message, and you cannot move a running thread to it.
- The pick stays with the thread and with the subagents inside it. A fork and a handoff to another provider start on Auto.
- A child thread starts on the account picked for its parent, and so do its own children. If that account cannot serve, the child does not start. A child keeps its account when you change the parent later, and you can change the child itself. A child of the other provider starts on Auto, because the parent's account cannot serve it.
- You can change the account of a running thread between turns. The next message uses it. If the new account belongs to another organization, the model can lose its earlier reasoning, or the provider can refuse the conversation. bb warns you first.
- Back on Auto, a conversation stays on its account until normal routing moves it.
- `--pinned-conversations finish` also applies to a picked thread: a conversation that is running when its account reaches the cap can finish there.

On the New thread screen, the pick is a pill in your message. Remove the pill to go back to Auto. The pill has three side effects:

- The agent gets one extra line that names the account.
- A thread title that bb takes from the message contains the account name and the start of that extra line.
- In a slash command, the account name and the extra line become part of the arguments. A command that you type after the pill runs only when a space follows it. To avoid both, start the thread on Auto and pick the account afterwards.

When a picked Codex account is at its provider's limit, or reaches its cap during a thread, Codex shows its own "You've hit your usage limit" text without the account's name.

## Caps and bumps

```sh
bb pool caps                                    # spend, caps, bumps, provider limits, stages, next account
bb pool caps set <account-id> --usd 2500        # or --off
bb pool caps bump <account-id> --usd 500 --note "Release week"
bb pool caps bumps --weeks 4                    # every bump with its time and note
bb pool caps stages claude <a>:90 <b>,<c>:75 <a>   # or --default
bb pool caps config --time-zone America/Los_Angeles --week-starts-on monday
bb pool spend --weeks 4                         # tokens per day, account and model
```

The week below is only for caps. A provider limit, such as the 7 days of a subscription, starts and resets at its own time, and each account has its own.

No account has a cap until you set one. A bump raises one account's cap until the week ends and leaves the cap itself unchanged. A change of the week moves the end of the active bumps with it. A negative amount (`--usd=-100`) takes back an earlier bump of the same week.

| Setting | Default | Meaning |
| --- | --- | --- |
| `--time-zone` | `America/Los_Angeles` | Time zone of the days and of the week. Recorded days keep the date they had, so a change near the start of a week can move a few hours of spend into the other week. |
| `--week-starts-on` | `monday` | First day of the week, from 00:00. |
| `--pinned-conversations` | `finish` | What a running conversation does when its account reaches the cap. `finish`: it stays until it is idle for 65 minutes, so the account can pass its cap. New conversations go elsewhere, and so do subagents that start after the cap was reached. `move`: it leaves at its next request. |

## Sidebar footer

Each account shows the percentage used and the time until the reset: of its cap with this week's bumps, and of each provider limit window. Hover an account for the dollars and the reset times. For a subscription the dollars are the estimated cost at API prices since that limit window started, not a bill. The refresh button reads the spend again and asks the providers for their limits, except for an account in error.

## How spend is counted

- The plugin reads the usage that the provider reports at the end of each response. It stores input, cache read, cache write and output tokens per account, model and day. It also keeps the time of each request for 35 days, to count the spend of a provider limit window from its exact start. It does not store prompts or replies.
- `src/caps/prices.ts` turns the tokens into US dollars at API list prices, with the fast and long-prompt rates. A price change also applies to the weeks already recorded.
- A subscription is not billed per token, so for those accounts the number is only a measure of use. It counts the requests that went through this pool, while the provider's percentage counts all use of the account.
- Usage recorded before 2026-12-28 has a day but no time. It counts at the end of its day, so a window that started on that day can include a few hours too many.
- A model without a price counts at the provider's highest price, and the report names it.
- A response that is cancelled or fails before its end has no final usage. The report shows how many there were, because the spend is then too low.
- Image generation, Codex search, and web search fees are not counted. A parent bb server counts the traffic that a nested server sends through it.
- A cap stops the next request, not a running one. Several long requests at once can pass it.
- Spend belongs to the account's entry in the pool. **Sign in again** keeps it. Removing the account and adding it again starts at zero, without a cap.

Other plugins can read the report from the discoverable RPC method `account-pool-caps.v1.spend`.

## Develop

```sh
npm ci --legacy-peer-deps
npm run typecheck
npm test
bb plugin build .
```

bb gives an agent's shell the route and token of the live pool. Unset `BB_ACCOUNT_POOL_PARENT_URL` and `BB_ACCOUNT_POOL_PARENT_TOKEN` before you run the tests.

[UPSTREAM.md](UPSTREAM.md) records the forked commit, the hooks in upstream's files, and how to take a new upstream version.
