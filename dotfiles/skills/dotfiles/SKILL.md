---
name: dotfiles
description: Check BB machine status for the chezmoi dotfiles checkout and report holds or failed updates.
---

Run `bb dotfiles status --json` to check Git status and read the latest target check. Report any hold or blocker with the machine name and reason.

Agents must never run `bb dotfiles update` or `bb dotfiles unhold`. Never call an RPC that starts an update or clears a hold. Never edit the `holds` setting. Ryan starts updates from Dotfiles settings or his terminal. An update can install packages and BB plugins.

Ryan sets and clears holds with `bb dotfiles hold --machine <name> --reason <text>` and `bb dotfiles unhold --machine <name>`.
