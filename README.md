# Skills

Reusable AI-agent skills intended to be safe for public sharing.

## Included

- `skills/agent-comms` — CLI + skill docs for coordinating live Claude Code, Codex, Hermes, OpenClaw, and Cursor sessions through tmux/paste-style transports.
- `skills/sessions` — named tmux session manager with a persistent registry, agent-aware launchers, recovery, and health checks.
- `skills/tmux` — small tmux helper skill and scripts for finding sessions and waiting on text.

## Install

Copy a skill folder into the target agent's skills directory, or point your agent/tooling at this repo if it supports external skill registries.

Examples:

```bash
mkdir -p ~/.agents/skills
cp -R skills/agent-comms ~/.agents/skills/agent-comms
cp -R skills/sessions ~/.agents/skills/sessions
cp -R skills/tmux ~/.agents/skills/tmux
```

## Safety

Before publishing or syncing externally, run a privacy/security audit over the file list and contents. This repo should not contain credentials, private transcripts, machine-local config, customer data, or personal workspace memory.
