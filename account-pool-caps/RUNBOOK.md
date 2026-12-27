# Cut over from the built-in pooler, and back

Both poolers can run at the same time. Each has its own accounts, sign-ins, and routing switches. The cutover turns routing on in the fork, then off in the built-in. bb reads the route at the start of every turn, so a running turn finishes on the old route and the next turn uses the new one.

**Do not remove the built-in plugin.** Its accounts and sign-ins are the way back.

`bb pool` belongs to the built-in while both are enabled. The commands below name the plugin instead: `bb plugin run account-pool` is the built-in, and `bb plugin run account-pool-caps` is the fork.

## Prepare

No session is affected until the cutover, if step 2 comes before step 3.

1. Install the fork from `main`, after its pull request is merged:

   ```sh
   bb plugin install git:https://github.com/ryanolson/bb-plugins.git --subdirectory account-pool-caps
   ```

2. Turn off its routing at once. Routing starts on, so the fork would take traffic as soon as it has an account.

   ```sh
   bb plugin run account-pool-caps routing claude --off
   bb plugin run account-pool-caps routing codex --off
   ```

3. Sign in each account, in **Settings > Account Pooler with weekly caps** or with `bb plugin run account-pool-caps account add --provider <claude|codex> --login`. Each sign-in is a separate login, so the built-in keeps its own.

   The command prints a next step that starts with `bb pool`, which is still the built-in. Replace that with `bb plugin run account-pool-caps`: `... account login-complete --session <id> --code-stdin` for Claude, `... account login-poll --session <id>` for Codex.
4. Put the accounts in the same order as in the built-in. `bb plugin run account-pool account list` shows that order. The fork gives every account a new id, so take the ids from `bb plugin run account-pool-caps account list` for `bb plugin run account-pool-caps account reorder <claude|codex> <id>...`. Copy the settings that differ from the defaults: `bb plugin run account-pool config`, then `bb plugin run account-pool-caps config set <key> <value>`.
5. Set the cap of each enterprise account, with the fork's ids: `bb plugin run account-pool-caps caps set <id> --usd 2500`, once for Claude and once for Codex. That also turns on the default stages. Check both with `bb plugin run account-pool-caps caps`: it must name the enterprise account in stages 1 and 3, and the subscription in stage 2.
6. Check that every account is `ready`: `bb plugin run account-pool-caps status`.

## Cut over

Do one provider first. Start with the one that has fewer running threads. The example uses Codex.

The fork does not know which account a running conversation uses, so it routes each one as new. The default stages would send them all to the enterprise account, which is another organization. Steps 1 and 4 prevent that.

1. Put the account that the built-in uses now first. `bb plugin run account-pool status` shows it as active. Use the fork's ids:

   ```sh
   bb plugin run account-pool-caps caps stages codex <active-id> <enterprise-id>
   ```

2. Switch the route:

   ```sh
   bb plugin run account-pool-caps routing codex && bb plugin run account-pool routing codex --off
   ```

   Keep this order, so that one route is always on. While both are on, bb uses the plugin that loaded first and logs "Plugin provider environment conflict".
3. Start a new thread on that provider and send one message. `bb plugin run account-pool-caps spend` must then show that model with tokens above 0, and `bb plugin run account-pool-caps caps` must show no note about a missing final usage. If the model is `unmetered` or the tokens are 0, the caps cannot work: roll back.
4. Send a message in each thread that must keep its account, and wait for the answer. That pins it. Then turn on the default stages:

   ```sh
   bb plugin run account-pool-caps caps stages codex --default
   ```

5. Do the same for Claude.

What to expect:

- A pin ends after 65 idle minutes. A conversation that was idle longer, or that sent nothing in step 4, follows the stages at its next message and can land on another account. That turn is slower and costs more, because nothing is cached there. The same happens later, for example when the week starts again and new conversations go back to the enterprise account.
- On that other account, the API drops the thinking blocks of recent Claude models. The request succeeds without that reasoning.
- Claude Code can refuse to continue a conversation from another organization with a 403. If that happens, start a new thread, or roll back. The built-in has the same risk when it changes accounts.
- `bb harness` has no pool route from the switch until the built-in is disabled, because it asks only the first pooler.

## Disable the built-in

A turn sends many requests on the route it started with, so wait for the turns, not only for the requests.

1. Wait until every thread that was running at the switch has ended its turn: `bb thread list --json`.
2. Check that `bb plugin run account-pool status --json` shows `"inFlight": 0` and that `lastUsedAt` of its accounts no longer changes.
3. Restart nested bb servers that were started from a thread before the switch. They keep the old route until then.
4. Run `bb plugin disable account-pool`. From now on `bb pool` is the fork's command. The provider-usage plugin that runs `bb pool status --json` then reads the fork.

If a turn still used the old route, it fails with a connection error. Send the message again.

## Update the fork

```sh
bb plugin update account-pool-caps
```

The plugin is installed from `main`, so this picks up what is merged there. Sign-ins, caps, bumps, and recorded tokens stay.

**Never run `bb plugin remove account-pool-caps`.** It deletes all of those, and every account needs a new sign-in. Do not change the install source either, because that takes a remove and a new install.

## Roll back

This works at any time, and takes effect at the next turn.

1. If the built-in is disabled, run `bb plugin enable account-pool`.
2. Switch the routes back:

   ```sh
   bb plugin run account-pool routing claude && bb plugin run account-pool-caps routing claude --off
   bb plugin run account-pool routing codex && bb plugin run account-pool-caps routing codex --off
   ```

3. Wait for the running turns as above, then run `bb plugin disable account-pool-caps`. Its accounts and recorded tokens stay for the next try.

If a built-in account shows an error, renew it with `bb plugin run account-pool account login <id>`.

## Keep one thread working

`bb plugin run account-pool bypass <thread-id>` or `bb plugin run account-pool-caps bypass <thread-id>`, for the pooler that has the routing, sends one thread to the login of its machine. That login must exist: `status` lists the threads on machines without a Claude login. `--off` ends the bypass.

## When every account of a provider is capped

Its requests fail with a quota error until the week ends. Provider Retry waits for that time. To continue earlier, raise the cap for this week with `bb pool caps bump <id> --usd <amount> --note <why>`. It takes effect at the next request.
