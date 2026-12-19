# claude-team

Five Claude Code machines working as one team: one lead, four workers. All shared state lives in a
single Cloudflare Durable Object; code moves through Git. Tuned for speed: small tasks, one small
pull request per task, merged as soon as the lead accepts it.

- `server/` — Cloudflare Worker: coordinator (Durable Object + SQLite), MCP server `team`, HTTP API, panel at `/panel/`
- `runner/` — `team work` (worker loop) and `team lead` (lead launcher) for each machine
- `plugin/` — Claude Code plugin `team`: lead and worker roles, protocol skill, hooks
- `API.md` — the wire contract between the three

## Server

```bash
cd server && npm install
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

Local: copy `.dev.vars.example` to `.dev.vars`, then `npx wrangler dev`.
For production, put `/panel` and `/api/admin` behind Cloudflare Access and set `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN`.

## Each machine

1. Create the machine in the panel (Overview → add machine) and copy its token; it is shown once.
2. Set `TEAM_URL`, `TEAM_TOKEN`, `TEAM_MACHINE` in the shell environment.
3. Install the plugin in Claude Code:
   ```
   /plugin marketplace add vladas9/map_team_work
   /plugin install team@claude-team
   ```
   and add the permission rule from `plugin/README.md`.
4. Install the runner: `cd runner && npm install && npm link`, then copy `config.example.json` to
   `~/.claude-team/config.json` and point `repo` at the project the team works on.
5. Run `team work` on workers, `team lead` on the lead machine.

## Tests

`cd runner && npm test` · `cd server && npx tsc --noEmit` · `claude plugin validate ./plugin --strict`
