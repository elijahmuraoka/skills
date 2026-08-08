# Edge Cases

Documented behaviors. Test cases live in `scripts/core.test.ts` and `scripts/tmux.test.ts`.

## Tmux server not running

`tmux list-sessions` exits non-zero with `no server running on …` (or, on newer tmux + named sockets, `error connecting to … (No such file or directory)`). The CLI treats both as an empty list, not an error.

## Name collisions

Tmux forbids `.` and `:` in session names (window/pane separators). The sanitizer replaces them with `-`. If the result collides with an existing session, `tomoji sessions new` exits 4 unless `--force` is passed. Force replacement temporarily renames the original, verifies the replacement, commits registry ownership, and only then removes the backup; a failed replacement restores the original.

`foo.bar` and `foo-bar` both sanitize to `foo-bar`. The second create errors with exit 4.

## Attached state

`kill` refuses to kill a session that has at least one attached client unless `--force` (or its `--yes` alias) is passed. `rename` on an attached session is safe and live-updates clients.

## Working directory missing

`new --repo <path>` resolves to absolute, then checks `fs.existsSync()`. Exits 1 with a clear message if missing. (Tmux silently falls back to `$HOME` otherwise, which is confusing.)

## Dead inner process

`tmux ls` keeps the session row even after the inner process exited (the wrapping shell typically stays). The reconciler relies on tmux session existence + `pane_dead`, not on the inner command. To force-cleanup, kill the session.

## Pane title vs purpose

Pane titles are unreliable (the shell's PS1 escape sequences overwrite them). The CLI stores the human task on the session itself via tmux user-options (`@purpose`). This survives renames, is visible to `tmux show-option -vt <name> @purpose`, and isn't fought by shells.

## Concurrent writes

Registry read-modify-write transactions hold `~/.tomoji/sessions.json.lock`. Stale recovery verifies that the recorded owner PID is gone, and lock owners release only their own unique token. An orphaned `.lock.recovery` file fails closed because safely reclaiming the recovery primitive itself is racy; verify its PID is gone before removing it manually. The final write uses a temporary file, `fsync`, and atomic rename, so readers never observe a partial registry.

## Reboot

On macOS the tmux server dies at reboot. After reboot, all registry entries appear `dead`. Run `tomoji sessions resurrect` to recreate them. Missing repositories and invalid stored commands are reported as failures and make the command exit non-zero; successfully recreated sessions are still persisted.

If tmux retained an all-dead session, `prune` preserves its registry entry. Resurrection atomically verifies that every pane is still dead, temporarily renames the retained row, and restores its original raw tmux name if the replacement fails, preserving scrollback and attached clients. Raw names are quoted as tmux command data during rollback. `setup`, `describe`, `rename`, and `kill` resolve the row by trusted server identity even after a raw tmux rename. Replacing an attached retained session, or a same-name retained session whose stored server provenance does not match, requires explicit `--force`; legacy or ambiguous ownership fails closed.

## Multi-socket

By default the CLI uses the server default socket. Pass `--socket <name>` to target `tmux -L <name>`. The shared registry records each entry's socket and scopes list, prune, resurrect, reconciliation, and destructive operations to that socket. A session name can be tracked on only one socket at a time; use a different name or kill and re-adopt it when moving between sockets.

Explicit socket labels accept only letters, numbers, `_`, and `-`. Path-like or comma-containing aliases are rejected so two spellings cannot reach one socket while producing different registry identities.

Omitting `--socket` inside tmux inherits the active server from `$TMUX`; the registry records that effective socket name and canonical `TMUX_TMPDIR` root. Explicit `--socket default` and an omitted socket outside tmux both canonicalize to the default server. Identical `-L` names under different roots remain distinct.

Custom path sockets created with `tmux -S <path>` are rejected by registry-backed commands. Their path cannot be reproduced by the CLI's `--socket <name>` (`tmux -L`) contract, so recording only the basename would target a different server later.

Legacy entries without socket provenance belong to the default socket and do not trust their historical `$N` id across a server restart. If an older entry actually came from a named socket, run `tomoji sessions prune` on the default socket and then `tomoji sessions adopt <name> --socket <socket>` to record it safely. Registry schema v3 is not downgrade-compatible with older CLIs that strip unknown provenance fields.

## Multi-host

The registry is **per-host**, identified by a stable `machineId` (hashed `IOPlatformUUID` / `/etc/machine-id`) with `hostname` as a fallback. A rename of the same machine (e.g. macOS Bonjour collision `mac-mini` → `Mac-mini-3`) auto-heals; a genuinely different machine is refused. To manage sessions on a remote host, SSH there and run the CLI there — don't try to share a registry over a network filesystem.

If a command refuses the registry as "written on a different host/machine" but it really is this machine (just renamed), run `tomoji sessions reclaim` to re-stamp ownership. The one case the guard can't auto-heal is a *legacy* registry (no `machineId` yet) whose hostname drifted before upgrade — `reclaim` is the recovery path. Never `reclaim` a registry another live machine shares via a synced home directory (Dropbox/iCloud/NFS): it would hijack the peer's state. `reclaim` confirms before acting (use `--yes` to skip).

## Quoting

Every tmux control invocation builds an argv array (`spawnSync(argv)`). Agent adapters render their inner argv with a shared POSIX-shell encoder before passing the single command string to `tmux new-session`, so spaces, empty arguments, quotes, substitutions, separators, and newlines remain argument data. Generic `new --cmd` and `exec` values are intentionally user-authored shell commands; verify them before execution rather than treating them as inert text.

## Permissions

Registry file mode `0600`. Directory mode `0700`. If your operations team runs `chmod -R` over `~/.tomoji/`, restore manually.

## Non-tty / scripted use

`setup` requires a TTY unless `--auto-adopt-all` is passed (which never prompts). Other commands work non-interactively and use exit codes (see below). Use `list --json` for machine-readable output.

## Exit codes

- `0` — success
- `1` — generic runtime error
- `2` — usage / missing required arg
- `3` — session not found
- `4` — session name or registry ownership collision
- `6` — `tmux` not installed or not on PATH

Match these in shell scripts driving the CLI.
