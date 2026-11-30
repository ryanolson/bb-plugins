---
name: dotfiles
description: Check BB machine status for the chezmoi dotfiles checkout and report holds or failed updates.
---

Run `bb dotfiles status --json` to refresh and inspect machine status. Report any hold or blocker with the machine name and reason.

Agents never run `bb dotfiles update` or trigger an update through the app or RPC. Ryan starts updates from Dotfiles settings or an owner terminal. An update can install packages and BB plugins.

Ryan sets and clears holds with `bb dotfiles hold --machine <name> --reason <text>` and `bb dotfiles unhold --machine <name>`.
