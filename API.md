# claude-team API contract

Single source of truth for the wire format between `server/`, `runner/` and `plugin/`.
All bodies are JSON. Errors: `{ "error": "<code>", "message": "..." }` with a 4xx/5xx status.

## Auth

- **Machine**: `Authorization: Bearer <machine token>`. Server stores only the SHA-256 hash.
  Applies to `/api/*` (except `/api/admin/*`), `/mcp`, `/ws`.
- **Admin**: `/api/admin/*` and `/panel`. In production these sit behind Cloudflare Access
  (server checks the `Cf-Access-Jwt-Assertion` header when `ACCESS_AUD` + `ACCESS_TEAM_DOMAIN`
  are configured). For local dev and bootstrap: `Authorization: Bearer ${ADMIN_TOKEN}` (Worker secret).
  A machine token never grants admin.

## Objects

```ts
type Task = {
  id: string; thread_id: string; title: string; spec: string; acceptance: string;
  status: 'pending'|'claimed'|'waiting'|'review'|'done'|'failed'|'cancelled';
  assignee: string|null;          // machine name
  depends_on: string[];           // task ids
  attempts: number; result: string|null; branch: string|null;
  review_notes: string|null; reported: boolean; created_at: number; updated_at: number;
};
type Thread = {
  id: string; title: string; goal: string; owner_machine: string|null;
  session_generation: number; rotate_requested: boolean;
  tasks_since_rotation: number; summary: string; status: 'active'|'closed';
};
type Machine = { id: string; name: string; status: 'online'|'offline'|'paused';
  last_seen: number; current_task: string|null; is_lead: boolean };
type MemoryEntry = { id: string; scope: 'global'|'thread'|'machine'; scope_id: string|null;
  key: string; content: string; tags: string[]; created_by: string; created_at: number };
type ModelConfig = { model: string; effort: string };   // e.g. {model:'opus', effort:'medium'}
```

`waiting` = worker called `ask_lead`; the task returns to `pending` (same assignee) when the lead answers.
Timestamps are epoch milliseconds.

## Machine HTTP API

| Method & path | Body / query | Response |
| --- | --- | --- |
| `POST /api/heartbeat` | `{ current_task?: string\|null }` | `{ ok: true, paused: boolean }` |
| `GET /api/config` | `?role=worker\|lead&thread_id=` | `ModelConfig` (override order: thread > machine > role) |
| `GET /api/state` | – | `{ plan_md, summary_md, lead: {machine, epoch, expires_at}\|null, open_tasks: Task[], decisions: {epoch,text,created_at}[] (last 20), machines: Machine[] }` |
| `GET /api/tasks` | `?thread_id=&status=&assignee=` | `{ tasks: Task[] }` |
| `POST /api/tasks/claim` | `{}` | `{ task: Task\|null, thread?: Thread, memory?: MemoryEntry[] }` — server atomically picks the best claimable task: `pending`, all deps `done`, assignee null or this machine, preferring threads owned by this machine. Sets thread owner if empty. Returns `task: null` when paused, rate-limited or nothing available. |
| `POST /api/tasks/:id/claim` | `{}` | `200` same shape, or `409 {error:'already_claimed'}` |
| `GET /api/tasks/:id` | – | `{ task: Task, thread: Thread, memory: MemoryEntry[] }` |
| `POST /api/tasks/:id/result` | `{ result: string, branch?: string, files?: string[], questions?: string[], auto?: boolean }` | `{ ok: true }` → status `review`, `reported = true` |
| `POST /api/tasks/:id/fail` | `{ error: string }` | `{ status }` → attempts+1; `pending` again, or `failed` at max attempts (3) |
| `GET /api/threads/:id` | – | `Thread` |
| `POST /api/threads/:id/summary` | `{ summary: string }` | `{ session_generation }` — stores summary (thread + memory), increments `session_generation`, clears `rotate_requested` and `tasks_since_rotation` |
| `POST /api/lead/take` | `{ takeover?: boolean }` | `200 { epoch, expires_at }` or `409 { error:'lead_held', holder, expires_at }`. With `takeover`, server messages the current lead asking to release and returns 409 until the lease is free. |
| `POST /api/lead/heartbeat` | `{ epoch }` | `200 { expires_at }` or `409 { error:'stale_epoch' }` |
| `POST /api/lead/release` | `{ epoch }` | `{ ok: true }` |

Lease TTL 120 s, heartbeat every 30 s. `epoch` increases by 1 on every successful take.
The server sets `rotate_requested` on a thread automatically after 8 tasks reported since the last rotation.

## WebSocket `/ws`

Machine auth via `Authorization` header (or `?token=` fallback). Hibernatable.

- client → server: `{ "type": "heartbeat", "current_task": string|null }` every 30 s
- server → client: `{ "type": "task_available" }`, `{ "type": "paused", "paused": boolean }`,
  `{ "type": "rotate_thread", "thread_id": string }`, `{ "type": "message" }`
- panel clients (admin auth) receive `{ "type": "changed", "what": "tasks"|"machines"|"threads"|... }`

Runner must also work with plain polling of `POST /api/tasks/claim` every 10 s if the socket is down.

## Admin HTTP API (`/api/admin/*`)

| Method & path | Purpose |
| --- | --- |
| `GET /machines`, `POST /machines {name}` → `{id, name, token}` (token shown once), `DELETE /machines/:id`, `POST /machines/:id/pause {paused}` | machines and tokens |
| `GET /roles`, `PUT /roles/:role {model, effort}` | role defaults (seed: lead = fable/medium, worker = opus/medium) |
| `GET /overrides`, `PUT /overrides {scope_type:'machine'\|'thread', scope_id, model, effort}`, `DELETE /overrides/:scope_type/:scope_id` | exceptions |
| `GET /tasks`, `POST /tasks {thread_id,title,spec,acceptance,depends_on?,assignee?}`, `PATCH /tasks/:id {action:'cancel'\|'reassign'\|'return', assignee?, notes?}` | tasks |
| `GET /threads`, `POST /threads {title, goal}`, `POST /threads/:id/restart`, `POST /threads/:id/transfer {machine}` | threads; both set `rotate_requested` (transfer also changes owner after the summary arrives) |
| `GET /memory?scope=&q=`, `PUT /memory/:id {content,tags}`, `DELETE /memory/:id` | memory |
| `GET /events?limit=`, `GET /decisions` | journal |
| `GET /messages`, `POST /messages {to, body}` | messages (from = `operator`) |
| `GET /state` | same as `/api/state` |

## MCP server `/mcp` (name: `team`)

Streamable HTTP, machine auth. Caller identity = the machine of the token. Lead-only tools take a
required `epoch: number` argument and are rejected with `stale_epoch` unless it matches the current lease
held by that machine.

| Tool | Args |
| --- | --- |
| `take_lead` / `release_lead` | `{}` / `{epoch}` |
| `get_state` | `{}` |
| `update_plan` (lead) | `{epoch, plan_md, summary_md}` |
| `log_decision` (lead) | `{epoch, text}` |
| `create_thread` (lead) | `{epoch, title, goal}` |
| `create_task` (lead) | `{epoch, thread_id, title, spec, acceptance, depends_on?, assignee?}` |
| `list_tasks` | `{thread_id?, status?, assignee?}` |
| `review_task` (lead) | `{epoch, task_id, verdict:'accept'\|'return', notes?}` |
| `get_task_context` | `{task_id}` |
| `report_result` | `{task_id, result, branch?, files?, questions?}` |
| `ask_lead` | `{task_id, question}` |
| `send_message` / `read_inbox` | `{to, body}` (`to` = machine name or `lead`) / `{}` |
| `remember` / `recall` | `{scope, scope_id?, key, content, tags?}` / `{query?, scope?, scope_id?, tags?}` |
| `list_machines` | `{}` |

Also: server `instructions` (short team protocol) and MCP prompts `become_lead`, `handoff`.
`remember` rejects content that looks like a secret (API keys, tokens, private keys, passwords).
Limits: max 3 attempts per task, 300 messages per sender per hour, 20 claimed tasks per machine per hour.

## Environment on each machine

`TEAM_URL` (e.g. `https://claude-team.<account>.workers.dev`), `TEAM_TOKEN`, `TEAM_MACHINE`.
Set by the runner per `claude` launch: `TEAM_TASK_ID` (worker), `TEAM_EPOCH` (lead), `CLAUDE_CODE_EFFORT_LEVEL`.
