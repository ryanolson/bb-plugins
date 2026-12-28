# Upstream

This plugin is a fork of bb's built-in Account Pooler. The upstream code is MIT licensed; see [LICENSE](LICENSE).

| | |
| --- | --- |
| Repository | https://github.com/get-bb/bb |
| Directory | `plugins/account-pool` |
| Commit | `d7a3c5d715c00f32decdbaf309e9b74e1ae89de7` |
| Tag | `desktop-v0.52.0` |
| Plugin SDK | `@get-bb/plugin-sdk` 0.6.255 |

## Hooks

Our code lives in `src/caps/`. Every line it needs in an upstream file carries the comment `[weekly-caps]`: `grep -rn '\[weekly-caps\]' *.tsx src/*.ts`. The hub sees only the four functions in `src/caps/hub-hooks.ts`, the `pickedAccount` option, and `splitThreadToken()`. A hub that gets no `caps` and no `pickedAccount` option behaves as upstream's.

| File | Place | What the hook does |
| --- | --- | --- |
| `src/hub.ts` | import, `HubOptions`, `createHub` | Takes the `caps` option. The default does nothing. |
| `src/hub.ts` | `cappedQuota()`, new | Reads a quota and marks it restricted while the account is capped. The result is never stored. |
| `src/hub.ts` | `status()` | Reads the quota through `cappedQuota()`, so a capped account shows as exhausted with a reset time. |
| `src/hub.ts` | `eligibility()`, `select()` | Reads the quota through `cappedQuota()`, so a capped account takes no conversation, except a pinned one under `finish`. `eligibility()` asks `caps.tiers()` for the order of the accounts, and keeps its own order when that returns null. `select()` passes the account the conversation is pinned to. |
| `src/hub.ts` | `pinnedAccount()`, new | Finds that pin. Only the `finish` setting uses it. |
| `src/hub.ts` | `evaluateAccountAvailability()` | Adds the end of the week to the retry time, also when the provider's own limit has no known end, and counts a cap as used-up quota. |
| `src/hub.ts` | end of `forward()` | Passes the response through `caps.meter()`, which counts its tokens. |
| `src/hub.ts` | `authenticate()`, `handle()`, `presentedToken()`, new | Splits `<token>.<thread id>`, which only picked threads present, and asks `pickedAccount` for the thread's account on every request. |
| `src/hub.ts` | `forward()`, `select()` | With a pick, the picked account is the only candidate. The pick moves the conversation's own pin, gets the retries of a pinned account, and never changes the provider's current account. |
| `src/hub.ts` | `pickedFailureResponse()`, new | Names the picked account and the reason. Uses status 400 when waiting cannot help. |
| `src/hub.ts`, `src/server.ts` | `retryAvailability()` | Looks only at the picked account of a picked thread. |
| `src/server.ts` | `contributeFor()` | Gives a picked thread its own token, also when no account can serve, so that it never uses a local login. |
| `src/server.ts` | after the quota store, `createHub()`, `registerPoolCli()` | Creates the caps, passes them on, and registers their RPC methods. |
| `src/cli.ts` | `registerPoolCli()` | Adds the `caps` and `spend` commands. |
| `settings-section.tsx` | `resetLabel()` | Shows the time of a reset, not only its date. |
| `app.tsx` | plugin definition | Adds the settings section and the sidebar footer item. |

The other differences from upstream are mechanical:

- The id is `account-pool-caps`, because bb reserves `account-pool`. It appears in the package name, `HUB_BASE_PATH`, `ROUTE`, `STATUS_CACHE_KEY`, the skill, and the tests.
- `components/`, `hooks/` and `lib/` hold the component registry files that the `@/` imports name.
- `package.json` and `tsconfig.json` do not use the bb workspace.

These names stay upstream's, because other plugins and bb look them up: the RPC methods, `x-bb-account-pool-token`, the environment variables, and the `pool` command.

The caps keep their own tables (`caps_usage`, `caps_recent`, `caps_bumps`, `caps_picks`) and their own key (`weekly-caps`). Do not add the tables to `QUOTA_MIGRATIONS`. bb numbers that list by position, so upstream's next migration would never run.

## Take a new upstream version

1. In a bb checkout, write the upstream change as a patch: `git diff <old tag> <new tag> -- plugins/account-pool | sed 's#skills/account-pool/#skills/account-pool-caps/#g' > /tmp/pool.patch`.
2. In this repository, apply it: `git apply --3way -p3 --directory=account-pool-caps /tmp/pool.patch`. Resolve the conflicts: expect them in `package.json`, `vitest.config.ts`, the ids in `src/server.test.ts`, and near the `[weekly-caps]` lines of `src/hub.ts`.
3. Rename the new uses of the id: `grep -rn '"account-pool"\|plugins/account-pool/http' src *.tsx`.
4. If the patch changes `package.json`, change `workspace:*` specifiers to published versions. Then run `npm install --legacy-peer-deps`.
5. If the patch adds `@/` imports, copy the files from `packages/plugin-registry/r/<item>.json` in the bb checkout. `scripts/check-plugin-forks.mjs` there shows the full procedure.
6. Run `npm run typecheck`, `npm test`, and `bb plugin build .`. Then build as a Git install does, in a second clone: `npm ci --omit=dev --legacy-peer-deps && bb plugin build .`. It fails when the UI imports a value from a file that uses `@get-bb/plugin-sdk`.
7. Update the table at the top of this file.
