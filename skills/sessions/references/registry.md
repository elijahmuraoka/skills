# Sessions Registry

Where it lives, what's in it, and how it's kept consistent with live tmux state.

## Location

`~/.tomoji/sessions.json`, mode `0600` (secrets-grade). The directory `~/.tomoji/` is created at mode `0700` if missing. The registry is **per-host** — it carries a top-level `hostname` plus a stable `machineId` (a SHA-256 of the macOS `IOPlatformUUID` / Linux `/etc/machine-id`; the raw hardware id is never stored).

**Identity guard.** On read, the CLI refuses a registry that belongs to a different machine:

- If both the stored and current `machineId` are present, they are authoritative: a **matching** id loads even if the hostname drifted (e.g. macOS renamed the host on a LAN name collision — `mac-mini` → `Mac-mini-3`), and the hostname is re-stamped on the next write. A **mismatching** id is refused.
- If no `machineId` is available on either side (legacy registries written before this field, or hosts that can't resolve one), it falls back to comparing `hostname`.

When it refuses but the machine really is this one (it was just renamed), run `tomoji sessions reclaim` to re-stamp ownership. Do **not** reclaim a registry that another live machine shares via a synced home directory — the registry is per-host and cannot be shared.

## Schema

```json
{
  "version": 3,
  "hostname": "example-host.local",
  "machineId": "9f2b…",
  "sessions": {
    "tomoji-fix-ci": {
      "name": "tomoji-fix-ci",
      "repo": "/path/to/repo",
      "task": "fix CI extraction regression",
      "host": "example-host.local",
      "created_at": "2026-04-27T16:42:00.000Z",
      "cmd": null,
      "tmux_session_id": "$3",
      "tmux_socket": null,
      "tmux_socket_root": "/private/tmp/tmux-501",
      "tmux_server_id": "51971:1785115987"
    }
  }
}
```

Fields:

- `name` — sanitized session name; primary key.
- `repo` — absolute path or null for ad-hoc sessions.
- `task` — human description; the source of truth for "what is this session for."
- `host` — `os.hostname()` at create time, for diagnostics if the registry is moved.
- `machineId` (top-level) — hashed stable machine id used by the identity guard above. Optional: absent in legacy registries, backfilled on the next write. **Mixed-version note:** an older CLI that doesn't know this field strips it when it rewrites the registry, downgrading to the hostname-only guard until a current CLI writes again.
- `created_at` — ISO-8601 UTC.
- `cmd` — command run inside the session at creation, used by `resurrect` to rebuild it. `null` means default shell.
- `tmux_session_id` — tmux's `#{session_id}` (e.g. `$3`). Stable across renames; used to detect raw tmux renames and retained all-dead sessions. `null` if the session was never observed or its server provenance is no longer trusted.
- `tmux_socket` — named tmux socket from `tmux -L`, or `null` for the default socket. Tmux ids are compared only within this socket.
- `tmux_socket_root` — canonical tmux socket directory derived from `TMUX_TMPDIR` and the user id. The same `-L` name under another root is a different server.
- `tmux_server_id` — tmux server incarnation (`#{pid}:#{start_time}`). A session id is trusted only while this value matches, because `$N` ids reset when a tmux server restarts.

Schema v3 adds socket-root and server-incarnation provenance. Legacy v1/v2 entries migrate as default-socket entries with no trusted server incarnation; the first coherent live name match persists the observed socket root, id, and server incarnation so later operations no longer use compatibility fallback. An entry missing socket-root provenance also drops its server trust on read. Downgrading to a v2 CLI is unsupported: old readers do not preserve v3 provenance fields. Upgrade every Tomoji installation that shares this registry before using named-socket lifecycle commands.

## Atomic write

Read-modify-write transactions hold `~/.tomoji/sessions.json.lock`. The lock records its owning PID and a unique token; stale recovery only breaks locks whose owner is no longer alive, and an owner releases only its own token. Recovery itself is serialized by `.lock.recovery`; an orphaned recovery lock fails closed and must be removed manually after verifying its owner is gone. Writes go to `sessions.json.tmp.<pid>`, are `fsync`'d, then `rename()`'d over the live file. POSIX `rename()` is atomic, so concurrent readers always see either the old or new file, never a partial one. A read-style `list` may write when it discovers new agent metadata or safely promotes legacy tmux provenance.

## Corruption recovery

If `sessions.json` is unparseable JSON, the CLI acquires the registry lock, re-reads the file, renames the still-current invalid file to `sessions.json.corrupt.<timestamp>`, and starts with an empty registry. Recovery is manual: inspect the corrupt file and re-add entries via `tomoji sessions adopt`.

## Reconciliation (registry vs live tmux)

Every read-style command (`list`, `setup`) merges the registry with `tmux list-sessions` output. Each entry resolves to one of:

- **live** — registry and tmux name, session id, server incarnation, and socket match.
- **renamed** — id, server incarnation, and socket match but the tmux name differs (someone ran raw `tmux rename-session`). The CLI follows the rename on next write.
- **dead** — registry has it but no live tmux session has its trusted identity. A matching all-panes-dead tmux row remains attached to this status so lifecycle commands can preserve or replace it safely.
- **untracked** — tmux has it but the registry doesn't.

`prune` drops dead entries whose tmux identity is gone, but preserves a matching all-panes-dead row for resurrection or explicit cleanup. `adopt` claims untracked live rows. `setup` walks tracked and untracked rows, including retained all-dead rows, and asks per-session.
