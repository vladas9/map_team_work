# team plugin

Claude Code plugin that teaches a session to work in the team: the `lead` and `worker` roles, the `team-protocol` skill, two hooks and the `team` MCP server. Install the same plugin on every machine; only the environment differs.

## Install

```
/plugin marketplace add <your-github>/claude-team
/plugin install team@claude-team
```

Update on a machine after a change in the repository: `/plugin marketplace update claude-team`.

Try it without installing: `claude --plugin-dir ./plugin`.

## Environment

Set on every machine, in the environment that starts `claude`:

| Variable | Value |
| --- | --- |
| `TEAM_URL` | Coordinator base URL, without a trailing path, e.g. `https://claude-team.<account>.workers.dev` |
| `TEAM_TOKEN` | This machine's token |
| `TEAM_MACHINE` | This machine's name |

The runner adds `TEAM_TASK_ID` for a worker run and `TEAM_EPOCH` for a lead session.

Without `TEAM_URL` and `TEAM_TOKEN` the hooks do nothing and the `team` MCP server does not connect. The rest of Claude Code works as usual.

## Permissions (one manual step)

A plugin cannot ship permission rules, so allow the team tools once per machine in `~/.claude/settings.json`:

```json
{ "permissions": { "allow": ["mcp__plugin_team_team__*"] } }
```

Tools of an MCP server that a plugin declares are named `mcp__plugin_<plugin>_<server>__<tool>`, so the rule is `mcp__plugin_team_team__*`, not `mcp__team__*`. Use `mcp__team__*` only if you added the server by hand with `claude mcp add team ...` instead of through the plugin.

Workers run unattended (`claude -p`), so also allow the commands they need (`git`, the project's test and build commands) in the same list.

## Contents

| Path | What it does |
| --- | --- |
| `.mcp.json` | `team` MCP server over HTTP at `${TEAM_URL}/mcp` with `Authorization: Bearer ${TEAM_TOKEN}` |
| `agents/lead.md` | Lead role: `claude --agent team:lead` |
| `agents/worker.md` | Worker role: `claude -p ... --agent team:worker` |
| `skills/team-protocol/SKILL.md` | Task size, result format, shared memory, thread handoff summary, git rules |
| `hooks/session-start.mjs` | `SessionStart`: adds the team state, and the task and thread when `TEAM_TASK_ID` is set, to the context |
| `hooks/stop-guard.mjs` | `Stop`: blocks once when the worker's task is still `claimed` and unreported, with a reminder to call `report_result` |

Both hooks need Node 20+, use a 4 second request timeout, and allow the session to continue silently when the coordinator is unreachable. The stop guard never blocks twice in a row: if the worker still does not report, the runner files its final message as an automatic result.

## Check

```
claude plugin validate ./plugin
claude plugin validate .
```
