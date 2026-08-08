# Skills for running coding agents together

Small, local tools for people who run Claude Code, Codex, Hermes, OpenClaw, or Cursor in tmux.

The repo covers two jobs:

1. Keep agent sessions named, recoverable, and easy to inspect.
2. Send work between live agent sessions without opening another terminal or losing the active conversation.

## Start here

| Skill | Use it when | What it does |
| --- | --- | --- |
| [`agent-comms`](skills/agent-comms/) | You need one agent to ask, hand off work to, or check another agent. | Routes messages to registered, supported live tmux sessions through paste/capture. It can invoke an agent CLI when no live session fits. |
| [`sessions`](skills/sessions/) | You have anonymous tmux panes, stale sessions, or need to launch an agent for a specific task. | Creates named sessions, records their repo and task, launches supported agents, and helps recover them after a restart. |
| [`tmux`](skills/tmux/) | You need a few focused tmux helpers. | Provides small utilities for finding sessions and waiting for text. |

## How the three skills work together

`tmux` provides focused helpers for inspecting tmux sessions and waiting for terminal output.

`sessions` creates and owns the named tmux session: its task, working repo, and lifecycle.

`agent-comms` owns the message: it routes to a registered, supported live REPL, pastes in the request, waits for a stable response, and returns it. The running agent remains the only writer to its own conversation state.

Use `tmux` for focused terminal helpers, `sessions` to start and organize work, and `agent-comms` when one running agent needs another running agent.

## Quick start

You need [Bun](https://bun.sh/) 1.3+ and [tmux](https://github.com/tmux/tmux). `agent-comms` also needs at least two supported agent CLIs installed.

```bash
git clone https://github.com/elijahmuraoka/skills.git ~/src/agent-skills
```

### 1. Inspect or create a named session

```bash
cd ~/src/agent-skills/skills/sessions
bun install
bash bin/sessions list
```

To create a detached session for a task:

```bash
bash bin/sessions new research --repo /path/to/repo --task "research the API" --no-attach
```

### 2. Configure agent messaging

```bash
cd ~/src/agent-skills/skills/agent-comms
bun install
bash bin/agent-comms discover
```

`discover` creates or updates `~/.agent-comms/registry.yaml` and probes the agent CLIs installed on your machine.

Each skill includes a `SKILL.md` with the commands, safety boundaries, and agent-specific behavior. Point your agent runtime at the skill folders, or copy the folders into the skills location it uses.

## Supported agent CLIs

`agent-comms` has live tmux adapters for:

- Claude Code
- Codex
- Hermes
- OpenClaw
- Cursor Agent

Adapters wait for an agent's ready state, deliver the message, and capture the response. Exact behavior and known limitations live in [`skills/agent-comms/SKILL.md`](skills/agent-comms/SKILL.md).

## Safety

These skills operate on local tmux sessions and local registries. Some commands create, rename, interrupt, or kill sessions. Read the relevant `SKILL.md` before using a mutating command.

This repository is intended for public sharing. It should never include credentials, private transcripts, customer data, machine-specific configuration, or personal workspace memory.

## Repository layout

```text
skills/
├── agent-comms/  # message live agent sessions
├── sessions/     # create and manage named tmux sessions
└── tmux/         # focused tmux helpers
```

## Contributing

Keep contributions self-contained, document behavior in the relevant `SKILL.md`, and include tests for runtime changes. Do not add credentials, local paths, private transcripts, or customer data.
