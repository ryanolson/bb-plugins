# Dotfiles

Dotfiles checks the chezmoi checkout for [dynamo-dotfiles](https://github.com/ryanolson/dynamo-dotfiles) on each BB machine. It checks Git on connected machines every 30 minutes. Open **Settings**, then **Dotfiles** in the sidebar, for machine status, **Check now**, update results, and the **Update** and **Update all** buttons. **Update all** asks for confirmation, then starts every machine that offers **Update**. Each machine gets the same checks as its own button, and the page lists any machine that refused.

Only Ryan starts updates or changes holds. This is a rule for agents. BB cannot tell an agent from the app when either calls the plugin RPC. An update can install packages and BB plugins.

The host entry needs Node.js 22.13 or later for `node:sqlite`. On an older runtime without that module, the machine shows **Blocked (The machine did not answer the dotfiles status check.)**.

## Commands

```sh
bb dotfiles status [--json]
bb dotfiles update --machine <name> [--yes]
bb dotfiles hold --machine <name> --reason <text>
bb dotfiles unhold --machine <name>
```

Ryan can click **Update** or **Update all**, or run the CLI with `--yes`. The CLI declines `update` and `unhold` requests with a BB thread ID. Agents never run either command, call the corresponding mutating RPCs, or edit the `holds` setting.

The CLI returns once the updater records its start. Run `bb dotfiles status` to see the result and the last target check.

Holds follow the host ID if a machine is renamed. The plugin starts with an empty hold list. Use this command to set the standing hold on `spark-p`.

```sh
bb dotfiles hold --machine spark-p --reason "don't pull dotfiles main until the k8s-leases plugin is verified"
```

## Checks and results

Git status reports HEAD (`current`), live `origin/main` (`latest`), ahead and behind counts, divergence, and source dirtiness. The schedule and CLI status use this check without rendering templates.

Opening Dotfiles settings or clicking **Check now** checks target files. The updater also checks targets. The first chezmoi status column counts local edits. The second counts pending changes. Script rows with `R` in the second column are excluded. Status shows edited paths and the time of the last target check.

An update refuses a hold, a dirty source, ahead or diverged history, local target edits, a checkout off `main`, or a changed upstream SHA. When HEAD matches upstream but targets are pending, the row still offers **Update** if the safety checks pass.

The updater records its start before preflight, which lets the host acknowledge it before slow checks run. It records refusals as failed results and preserves retry eligibility for the same commit. If the checkout and targets are already current, it records a no-op. Otherwise it pulls with fast-forward only, then runs `chezmoi apply --no-tty` with a 15-minute limit. It verifies HEAD and target status after apply.

`~/.local/state/bb-dotfiles/result.json` stores the last outcome, exit code, and a short tail of stage messages. Target checks include edited paths. All command output, diffs, and file contents stay private.

On Linux, a systemd user scope keeps the updater outside the BB daemon cgroup. The updater uses a detached child when a user scope is unavailable. On the next status check, a dead updater becomes a failed result. If an old command is still running, status allows a retry once it exits.

## Development

```sh
cd dotfiles
npm ci
timeout 60 npm test
bb plugin build
DOTFILES_TEST_HOST_ENTRY=./dist/host.js timeout 60 npm test
```

Tests use temporary Git repositories and a fake `chezmoi` command. Dotfiles uses BB's native plugin settings section for per-machine controls. It declares a server, a host entry, and an app entry.

A status check can finish after an update has started. The server keeps the newer update state so an older reply cannot restore the Update button. See [server.test.ts](server.test.ts).
