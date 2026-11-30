# Dotfiles

Dotfiles checks the chezmoi checkout for [dynamo-dotfiles](https://github.com/ryanolson/dynamo-dotfiles) on each BB machine. It checks connected machines every 30 minutes. Open **Settings → Installed plugins → Dotfiles** for machine status, **Refresh**, update results, and the **Update** button.

Ryan starts updates. An update can install packages and BB plugins. Agents never run `bb dotfiles update`. The schedule only checks status.

## Commands

```sh
bb dotfiles status [--json]
bb dotfiles update --machine <name> [--yes]
bb dotfiles hold --machine <name> --reason <text>
bb dotfiles unhold --machine <name>
```

Ryan can click **Update** or run the CLI with `--yes` from a terminal outside a BB thread. The CLI returns once the machine accepts the update. Run `bb dotfiles status` to see the result.

Holds follow the host ID if a machine is renamed. The plugin starts with an empty hold list. Use this command to set the standing hold on `spark-p`.

```sh
bb dotfiles hold --machine spark-p --reason "don't pull dotfiles main until the k8s-leases plugin is verified"
```

## Checks and results

Status reports HEAD (`current`), the live `origin/main` SHA (`latest`), ahead and behind counts, divergence, source dirtiness, and target counts. The first chezmoi status column counts local edits. The second counts pending changes. Script rows with `R` in the second column are excluded. Status fetches missing commit objects when it needs them to count history.

An update refuses a hold, a dirty source, ahead or diverged history, local target edits, a checkout off `main`, or a changed upstream SHA. The host uses a fast-forward-only pull to the approved SHA, then runs `chezmoi apply --no-tty` with a 15-minute limit. It checks HEAD and target status after apply. A failed apply can be retried when the safety checks pass.

`~/.local/state/bb-dotfiles/result.json` stores the last pass or fail, exit code, and a short tail of stage messages. Command output, file paths, and file contents stay out of the report. The detached updater writes the result even if an install script reloads the plugin.

If an update never completes, status blocks further runs. Ryan can remove `~/.local/state/bb-dotfiles/active.json` after checking that the updater and its commands have stopped.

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
