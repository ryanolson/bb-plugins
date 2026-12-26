# bb-plugin-account-pool-caps

bb's built-in Account Pooler, with three additions: it counts the tokens each pooled account spends, it enforces a weekly cap per account, and it shows both in the sidebar footer. [PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md) describes the pooler itself.

To replace a running built-in pooler, follow [RUNBOOK.md](RUNBOOK.md). Do not install this plugin next to it without reading the first section.

## Caps

```sh
bb pool caps                              # spend this week and cap, per account
bb pool caps set <account-id> --usd 250   # or --off
bb pool caps config --time-zone America/Denver --week-starts-on monday
bb pool caps config --pinned-conversations finish
bb pool spend --weeks 4                   # tokens per day, account and model
```

No account has a cap until you set one. An account that reaches its cap takes no requests until the week ends at local midnight. The pooler then picks among the other accounts as it always does, and your account order does not change. Only the `finish` setting below makes an exception.

| Setting | Default | Meaning |
| --- | --- | --- |
| `--time-zone` | `America/Denver` | Time zone of the days and of the week. Recorded days keep the date they had, so a change near the start of a week can move a few hours of spend into the other week. |
| `--week-starts-on` | `monday` | First day of the week, from 00:00. |
| `--pinned-conversations` | `move` | `move`: every conversation leaves a capped account at its next request. `finish`: a conversation that used the account in the last 65 minutes stays on it. Its subagents and new conversations do not. |

With the `stay` account selection, new conversations do not go back to the capped account when the next week starts. They stay on the account that took over.

## How spend is counted

- The plugin reads the usage that the provider reports at the end of each response. It stores input, cache read, cache write and output tokens per account, model and day. It does not store prompts or replies.
- `src/caps/prices.ts` turns the tokens into US dollars at API list prices, with the fast and long-prompt rates. A price change also applies to the weeks already recorded.
- A subscription is not billed per token, so for those accounts the number is only a measure of use.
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
