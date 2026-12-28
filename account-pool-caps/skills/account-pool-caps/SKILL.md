---
name: account-pool-caps
description: "Configure or diagnose Account Pooler accounts, authentication, quota routing, failover, weekly spend caps, and token counts through bb pool."
---

# Account Pooler

Use `bb pool` for this plugin's accounts and routes. Inspect current state with
`bb pool status --json` and `bb pool account list --json` before changing routing.
Use `bb pool --help` for available commands.

For account sign-in and re-login, secret handling, quota refresh, routing settings,
ordering, or failover, read
[references/accounts-and-routing.md](references/accounts-and-routing.md).

`bb pool caps` shows each account's weekly cap, bumps and estimated spend in the cap
week, each provider limit window with its own spend and reset time, the stages of each provider, and where the next new conversation goes;
`bb pool spend` shows the tokens per day and model. A capped account reports
`exhausted` with the restriction `weekly_spend_cap` until the week ends. Change a
cap (`bb pool caps set <id> --usd <amount>` or `--off`), a bump (`bb pool caps bump`)
or the stages (`bb pool caps stages`) only when the user asks: they decide what money
is spent.

While the built-in Account Pooler is enabled too, `bb pool` is its command. Then
use `bb plugin run account-pool-caps <command>` for this plugin.

Use stdin or the supported sign-in flows for credentials; never put secret values
in command arguments or chat. Confirm the resulting account and routing state.
Do not enable the plugin or change accounts unless the requested task calls for it.

Pooled rate-limit failures can be retried by Provider Retry using the pool’s
earliest usable account, even if the provider omits structured quota events.
Inspect `bb provider-retry explain <thread-id> --json` for the last decision
and `bb provider-retry status <thread-id> --json` for pending retries.
