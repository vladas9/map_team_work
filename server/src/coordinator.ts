// Coordinator: the single Durable Object (idFromName("main")) that owns ALL team
// state. The Worker and every McpAgent instance talk to it over RPC, so task
// claims and the lead lease are serialized in one place.

import { DurableObject } from "cloudflare:workers";
import schema from "./schema.sql";

// ---- limits (API.md) ---------------------------------------------------------
const LEASE_MS = 120_000;
const ONLINE_MS = 90_000; // 3 missed 30 s heartbeats => offline
const STALE_CLAIM_MS = 5 * 60_000; // claimed task whose machine is silent this long is requeued
const MAX_ATTEMPTS = 3;
const MAX_MESSAGES_PER_HOUR = 300;
const MAX_CLAIMS_PER_HOUR = 20;
const ROTATE_AFTER_TASKS = 8;
const HOUR = 3_600_000;
const MAX_EVENTS = 5000;

const MAX_TITLE = 300;
const MAX_TEXT = 60_000; // spec, acceptance, result, plan, summary
const MAX_MESSAGE = 8_000;
const MAX_MEMORY = 16_000;
const MAX_KEY = 200;

const TASK_STATUSES = ["pending", "claimed", "waiting", "review", "done", "failed", "cancelled"];
const RESERVED_NAMES = new Set(["lead", "operator", "system", "admin"]);

// ---- wire types (API.md) ------------------------------------------------------
export type Task = {
  id: string; thread_id: string; title: string; spec: string; acceptance: string;
  status: string; assignee: string | null; depends_on: string[];
  attempts: number; result: string | null; branch: string | null;
  review_notes: string | null; reported: boolean; created_at: number; updated_at: number;
  files: string[]; questions: string[]; // extra, additive
};
export type Thread = {
  id: string; title: string; goal: string; owner_machine: string | null;
  session_generation: number; rotate_requested: boolean;
  tasks_since_rotation: number; summary: string; status: string;
};
export type Machine = {
  id: string; name: string; status: "online" | "offline" | "paused";
  last_seen: number; current_task: string | null; is_lead: boolean;
};
export type MemoryEntry = {
  id: string; scope: string; scope_id: string | null; key: string; content: string;
  tags: string[]; created_by: string; created_at: number;
};

type Row = Record<string, any>;
type Actor = { kind: "admin"; name: "operator" } | { kind: "machine"; id: string; name: string };
export type HttpAuth = { admin: true } | { tokenHash: string };
export type RpcResult = { status: number; json: string };

class ApiError extends Error {
  constructor(public status: number, public code: string, message?: string, public extra: Row = {}) {
    super(message ?? code);
  }
}
const bad = (message: string) => new ApiError(400, "bad_request", message);
const notFound = (what: string) => new ApiError(404, "not_found", `${what} not found`);

// ---- secret detection for `remember` -------------------------------------------
const SECRET_PATTERNS: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ["API key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["Stripe key", /\b[srp]k_(live|test)_[A-Za-z0-9]{16,}/],
  ["GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["AWS access key", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["Slack token", /\bxox[abeprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["team machine token", /\bctm_[0-9a-f]{32,}/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["bearer token", /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
  ["credentials in URL", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i],
  [
    "password or key assignment",
    /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|пароль|токен)["']?\s*[:=]\s*["']?[^\s"']{6,}/i,
  ],
];
export function looksLikeSecret(text: string): string | null {
  for (const [label, re] of SECRET_PATTERNS) if (re.test(text)) return label;
  return null;
}

// ---- small helpers ------------------------------------------------------------
function newId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return prefix + "_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function parseJson<T>(text: unknown, fallback: T): T {
  try { return typeof text === "string" ? (JSON.parse(text) as T) : fallback; } catch { return fallback; }
}
function str(body: Row, key: string, opts: { max?: number; required?: boolean; def?: string } = {}): string {
  const v = body[key];
  if (v === undefined || v === null) {
    if (opts.required) throw bad(`'${key}' is required`);
    return opts.def ?? "";
  }
  if (typeof v !== "string") throw bad(`'${key}' must be a string`);
  if (opts.required && !v.trim()) throw bad(`'${key}' must not be empty`);
  if (opts.max && v.length > opts.max) throw new ApiError(413, "too_large", `'${key}' exceeds ${opts.max} characters`);
  return v;
}
function strList(body: Row, key: string, maxItems = 200): string[] {
  const v = body[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw bad(`'${key}' must be an array of strings`);
  if (v.length > maxItems) throw bad(`'${key}' has too many items`);
  return v as string[];
}
const like = (s: string) => "%" + s.replace(/[\\%_]/g, (c) => "\\" + c) + "%";

function toTask(r: Row): Task {
  return {
    id: r.id, thread_id: r.thread_id, title: r.title, spec: r.spec, acceptance: r.acceptance,
    status: r.status, assignee: r.assignee ?? null, depends_on: parseJson<string[]>(r.depends_on, []),
    attempts: r.attempts, result: r.result ?? null, branch: r.branch ?? null,
    review_notes: r.review_notes ?? null, reported: !!r.reported,
    created_at: r.created_at, updated_at: r.updated_at,
    files: parseJson<string[]>(r.files, []), questions: parseJson<string[]>(r.questions, []),
  };
}
function toThread(r: Row): Thread {
  return {
    id: r.id, title: r.title, goal: r.goal, owner_machine: r.owner_machine ?? null,
    session_generation: r.session_generation, rotate_requested: !!r.rotate_requested,
    tasks_since_rotation: r.tasks_since_rotation, summary: r.summary, status: r.status,
  };
}
function toMemory(r: Row): MemoryEntry {
  return {
    id: r.id, scope: r.scope, scope_id: r.scope_id || null, key: r.key, content: r.content,
    tags: parseJson<string[]>(r.tags, []), created_by: r.created_by, created_at: r.created_at,
  };
}

export class Coordinator extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(schema);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private q(query: string, ...params: unknown[]): Row[] {
    return this.sql.exec(query, ...params).toArray() as Row[];
  }
  private one(query: string, ...params: unknown[]): Row | null {
    return this.q(query, ...params)[0] ?? null;
  }

  // ==== RPC entry points ========================================================

  async authMachine(tokenHash: string): Promise<{ id: string; name: string } | null> {
    const m = this.one("SELECT id, name FROM machines WHERE token_hash = ?", tokenHash);
    return m ? { id: m.id, name: m.name } : null;
  }

  /** HTTP API. `path` is the part after `/api`. */
  async http(auth: HttpAuth, method: string, path: string, query: Record<string, string>, bodyText: string | null): Promise<RpcResult> {
    return this.run(() => {
      let body: Row = {};
      if (bodyText && bodyText.trim()) {
        try { body = JSON.parse(bodyText); } catch { throw bad("body is not valid JSON"); }
        if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("body must be a JSON object");
      }
      const seg = path.split("/").filter(Boolean).map(decodeURIComponent);
      if ("admin" in auth) {
        if (seg[0] !== "admin") throw new ApiError(403, "forbidden", "admin credentials are only valid for /api/admin/*");
        return this.adminRoute(method, seg.slice(1), query, body);
      }
      if (seg[0] === "admin") throw new ApiError(403, "forbidden", "a machine token does not grant admin access");
      const m = this.one("SELECT id, name FROM machines WHERE token_hash = ?", auth.tokenHash);
      if (!m) throw new ApiError(401, "unauthorized", "unknown machine token");
      return this.machineRoute({ kind: "machine", id: m.id, name: m.name }, method, seg, query, body);
    });
  }

  /** MCP tool call on behalf of a machine. */
  async tool(machineId: string, name: string, argsJson: string): Promise<RpcResult> {
    return this.run(() => {
      const m = this.one("SELECT id, name FROM machines WHERE id = ?", machineId);
      if (!m) throw new ApiError(401, "unauthorized", "machine no longer exists");
      return this.toolCall({ kind: "machine", id: m.id, name: m.name }, name, parseJson<Row>(argsJson, {}));
    });
  }

  private async run(fn: () => unknown): Promise<RpcResult> {
    try {
      const data = fn();
      await this.schedule();
      return { status: 200, json: JSON.stringify(data ?? { ok: true }) };
    } catch (e) {
      if (e instanceof ApiError) {
        return { status: e.status, json: JSON.stringify({ error: e.code, message: e.message, ...e.extra }) };
      }
      console.error("coordinator error", e);
      return { status: 500, json: JSON.stringify({ error: "internal", message: String((e as Error)?.message ?? e) }) };
    }
  }

  // ==== events, sockets, alarm ==================================================

  /** Every mutation goes through here: audit row + `changed` push to panel sockets. */
  private log(actor: string, type: string, payload: Row, what: string) {
    this.sql.exec("INSERT INTO events (ts, actor, type, payload) VALUES (?, ?, ?, ?)", Date.now(), actor, type, JSON.stringify(payload));
    this.send("admin", { type: "changed", what });
  }
  private send(tag: string, msg: Row) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets(tag)) {
      try { ws.send(text); } catch { /* socket is closing */ }
    }
  }
  private sendMachine(name: string | null | undefined, msg: Row) {
    if (!name) return;
    const m = this.one("SELECT id FROM machines WHERE name = ?", name);
    if (m) this.send("m:" + m.id, msg);
  }
  private taskAvailable() {
    this.send("machine", { type: "task_available" });
  }

  /** WebSocket upgrade. The Worker has already authenticated and set x-team-auth. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const who = request.headers.get("x-team-auth");
    if (!who) return new Response("unauthorized", { status: 401 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    if (who === "admin") {
      this.ctx.acceptWebSocket(server, ["admin"]);
      server.serializeAttachment({ kind: "admin" });
    } else {
      const m = this.one("SELECT * FROM machines WHERE id = ?", who);
      if (!m) return new Response("unauthorized", { status: 401 });
      this.ctx.acceptWebSocket(server, ["machine", "m:" + m.id]);
      server.serializeAttachment({ kind: "machine", id: m.id });
      this.touch(m.id, undefined);
      server.send(JSON.stringify({ type: "paused", paused: !!m.paused }));
      if (!m.paused && this.one("SELECT 1 AS x FROM tasks WHERE status = 'pending' LIMIT 1")) {
        server.send(JSON.stringify({ type: "task_available" }));
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    const msg = parseJson<Row>(message, {});
    const att = (ws.deserializeAttachment() ?? {}) as Row;
    if (msg.type === "heartbeat" && att.kind === "machine") {
      if (!this.one("SELECT 1 AS x FROM machines WHERE id = ?", att.id)) { ws.close(4401, "machine removed"); return; }
      this.touch(att.id, "current_task" in msg ? (msg.current_task ?? null) : undefined);
      await this.schedule();
    }
  }
  async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch { /* already closed */ }
  }
  async webSocketError(ws: WebSocket) {
    try { ws.close(1011); } catch { /* already closed */ }
  }

  /** Alarm: lead lease expiry + requeue of tasks stranded on dead machines. */
  async alarm() {
    this.lease(); // expires the lease if it is over
    const cutoff = Date.now() - STALE_CLAIM_MS;
    const stale = this.q(
      `SELECT t.id, t.assignee FROM tasks t LEFT JOIN machines m ON m.name = t.assignee
       WHERE t.status = 'claimed' AND (m.id IS NULL OR m.last_seen < ?) AND COALESCE(t.claimed_at, 0) < ?`,
      cutoff, cutoff,
    );
    for (const t of stale) {
      const done = this.q(
        "UPDATE tasks SET status = 'pending', assignee = NULL, updated_at = ? WHERE id = ? AND status = 'claimed' RETURNING id",
        Date.now(), t.id,
      );
      if (done.length) this.log("system", "task.requeued", { task_id: t.id, was: t.assignee, reason: "machine_offline" }, "tasks");
    }
    if (stale.length) this.taskAvailable();
    this.sql.exec("DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?", MAX_EVENTS);
    await this.schedule();
  }

  private async schedule() {
    const lease = this.one("SELECT machine_id, expires_at FROM lead_lease WHERE id = 1")!;
    let next: number | null = lease.machine_id ? lease.expires_at : null;
    if (this.one("SELECT 1 AS x FROM tasks WHERE status = 'claimed' LIMIT 1")) {
      const sweep = Date.now() + 60_000;
      next = next === null ? sweep : Math.min(next, sweep);
    }
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 50));
  }

  // ==== machines ================================================================

  private machineView(r: Row, leadId: string | null): Machine {
    const status = r.paused ? "paused" : Date.now() - r.last_seen < ONLINE_MS ? "online" : "offline";
    return { id: r.id, name: r.name, status, last_seen: r.last_seen, current_task: r.current_task ?? null, is_lead: r.id === leadId };
  }
  private machines(): Machine[] {
    const leadId = this.lease().machine_id;
    return this.q("SELECT * FROM machines ORDER BY name").map((r) => this.machineView(r, leadId));
  }
  private touch(id: string, currentTask: string | null | undefined) {
    const before = this.one("SELECT last_seen, current_task, paused FROM machines WHERE id = ?", id);
    if (!before) return;
    const now = Date.now();
    if (currentTask === undefined) this.sql.exec("UPDATE machines SET last_seen = ? WHERE id = ?", now, id);
    else this.sql.exec("UPDATE machines SET last_seen = ?, current_task = ? WHERE id = ?", now, currentTask, id);
    const wasOnline = now - before.last_seen < ONLINE_MS;
    if (!wasOnline || (currentTask !== undefined && (before.current_task ?? null) !== currentTask)) {
      this.send("admin", { type: "changed", what: "machines" }); // presence only: not an audited mutation
    }
  }
  private machineByName(name: string): Row | null {
    return this.one("SELECT * FROM machines WHERE name = ?", name);
  }

  // ==== lead lease ==============================================================

  private lease(): { machine_id: string | null; epoch: number; expires_at: number } {
    const l = this.one("SELECT machine_id, epoch, expires_at FROM lead_lease WHERE id = 1")!;
    if (l.machine_id && l.expires_at <= Date.now()) {
      this.sql.exec("UPDATE lead_lease SET machine_id = NULL, expires_at = 0 WHERE id = 1");
      const m = this.one("SELECT name FROM machines WHERE id = ?", l.machine_id);
      this.log("system", "lead.expired", { machine: m?.name ?? l.machine_id, epoch: l.epoch }, "lead");
      return { machine_id: null, epoch: l.epoch, expires_at: 0 };
    }
    return { machine_id: l.machine_id ?? null, epoch: l.epoch, expires_at: l.expires_at };
  }
  private leadView() {
    const l = this.lease();
    if (!l.machine_id) return null;
    const m = this.one("SELECT name FROM machines WHERE id = ?", l.machine_id);
    return { machine: m?.name ?? l.machine_id, epoch: l.epoch, expires_at: l.expires_at };
  }
  /** Fencing: the caller must hold the current lease with exactly this epoch. */
  private requireLead(actor: Actor, epoch: unknown) {
    if (actor.kind !== "machine") throw new ApiError(403, "forbidden");
    if (typeof epoch !== "number" || !Number.isInteger(epoch)) throw bad("'epoch' (number) is required");
    const l = this.lease();
    if (l.machine_id !== actor.id || l.epoch !== epoch) {
      throw new ApiError(409, "stale_epoch", "this machine does not hold the lead lease with that epoch", { current_epoch: l.epoch });
    }
    return l;
  }
  private takeLead(actor: Actor & { kind: "machine" }, takeover: boolean) {
    const l = this.lease();
    if (l.machine_id && l.machine_id !== actor.id) {
      const holder = this.one("SELECT name FROM machines WHERE id = ?", l.machine_id)?.name ?? l.machine_id;
      if (takeover) {
        this.insertMessage(actor.name, holder, `${actor.name} asks to take over the lead role. Finish the current step, record state with update_plan, then call release_lead.`, null);
        this.log(actor.name, "lead.takeover_requested", { holder }, "messages");
      }
      throw new ApiError(409, "lead_held", `lead is held by ${holder}`, { holder, expires_at: l.expires_at });
    }
    const epoch = l.epoch + 1;
    const expires_at = Date.now() + LEASE_MS;
    this.sql.exec("UPDATE lead_lease SET machine_id = ?, epoch = ?, expires_at = ? WHERE id = 1", actor.id, epoch, expires_at);
    this.log(actor.name, "lead.taken", { epoch }, "lead");
    return { epoch, expires_at };
  }
  private leadHeartbeat(actor: Actor, epoch: unknown) {
    this.requireLead(actor, epoch);
    const expires_at = Date.now() + LEASE_MS;
    this.sql.exec("UPDATE lead_lease SET expires_at = ? WHERE id = 1", expires_at);
    return { expires_at };
  }
  private releaseLead(actor: Actor, epoch: unknown) {
    this.requireLead(actor, epoch);
    this.sql.exec("UPDATE lead_lease SET machine_id = NULL, expires_at = 0 WHERE id = 1");
    this.log(actor.name, "lead.released", { epoch }, "lead");
    return { ok: true };
  }

  // ==== state ===================================================================

  private state() {
    const s = this.one("SELECT plan_md, summary_md FROM state WHERE id = 1")!;
    return {
      plan_md: s.plan_md as string,
      summary_md: s.summary_md as string,
      lead: this.leadView(),
      open_tasks: this.q("SELECT * FROM tasks WHERE status NOT IN ('done', 'cancelled') ORDER BY created_at").map(toTask),
      decisions: this.q("SELECT epoch, text, created_at FROM decisions ORDER BY id DESC LIMIT 20"),
      machines: this.machines(),
    };
  }

  private config(actor: Actor & { kind: "machine" }, role: string, threadId: string) {
    if (role !== "worker" && role !== "lead") throw bad("role must be 'worker' or 'lead'");
    const pick = (r: Row | null) => (r ? { model: r.model as string, effort: r.effort as string } : null);
    return (
      (threadId ? pick(this.one("SELECT model, effort FROM overrides WHERE scope_type = 'thread' AND scope_id = ?", threadId)) : null) ??
      pick(this.one("SELECT model, effort FROM overrides WHERE scope_type = 'machine' AND scope_id IN (?, ?) ORDER BY scope_id = ? DESC", actor.name, actor.id, actor.name)) ??
      pick(this.one("SELECT model, effort FROM roles WHERE role = ?", role)) ??
      { model: role === "lead" ? "fable" : "opus", effort: "medium" }
    );
  }

  // ==== threads =================================================================

  private thread(id: string): Row {
    const t = this.one("SELECT * FROM threads WHERE id = ?", id);
    if (!t) throw notFound("thread");
    return t;
  }
  private createThread(actor: string, body: Row): Thread {
    const id = newId("th");
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO threads (id, title, goal, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      id, str(body, "title", { required: true, max: MAX_TITLE }), str(body, "goal", { max: MAX_TEXT }), now, now,
    );
    this.log(actor, "thread.created", { thread_id: id }, "threads");
    return toThread(this.thread(id));
  }
  private threadMemory(threadId: string): MemoryEntry[] {
    return this.q("SELECT * FROM memory WHERE scope = 'thread' AND scope_id = ? ORDER BY created_at DESC LIMIT 50", threadId).map(toMemory);
  }
  /** New session generation; clears rotation flags and applies a pending transfer. */
  private bumpGeneration(threadId: string): number {
    this.sql.exec(
      `UPDATE threads SET session_generation = session_generation + 1, rotate_requested = 0, tasks_since_rotation = 0,
         owner_machine = COALESCE(pending_owner, owner_machine), pending_owner = NULL, updated_at = ? WHERE id = ?`,
      Date.now(), threadId,
    );
    return this.thread(threadId).session_generation;
  }
  private requestRotation(actor: string, threadId: string, reason: string) {
    const t = this.thread(threadId);
    this.sql.exec("UPDATE threads SET rotate_requested = 1, updated_at = ? WHERE id = ?", Date.now(), threadId);
    this.log(actor, "thread.rotate_requested", { thread_id: threadId, reason }, "threads");
    this.sendMachine(t.owner_machine, { type: "rotate_thread", thread_id: threadId });
  }
  private saveSummary(actor: Actor & { kind: "machine" }, threadId: string, body: Row) {
    const t = this.thread(threadId);
    if (t.owner_machine && t.owner_machine !== actor.name) {
      throw new ApiError(403, "not_owner", `thread is owned by ${t.owner_machine}`);
    }
    const summary = str(body, "summary", { required: true, max: MAX_TEXT });
    this.sql.exec("UPDATE threads SET summary = ? WHERE id = ?", summary, threadId);
    this.upsertMemory(actor.name, "thread", threadId, "summary", summary, ["summary"]);
    const session_generation = this.bumpGeneration(threadId);
    this.log(actor.name, "thread.summary", { thread_id: threadId, session_generation }, "threads");
    if (this.thread(threadId).owner_machine !== t.owner_machine) this.taskAvailable();
    return { session_generation };
  }
  private restartThread(threadId: string) {
    const t = this.thread(threadId);
    if (!t.owner_machine) {
      // No machine holds a session for this thread yet: nothing to summarize.
      const session_generation = this.bumpGeneration(threadId);
      this.log("operator", "thread.restarted", { thread_id: threadId, session_generation }, "threads");
    } else {
      this.requestRotation("operator", threadId, "restart");
    }
    return toThread(this.thread(threadId));
  }
  private transferThread(threadId: string, body: Row) {
    const t = this.thread(threadId);
    const target = this.machineByName(str(body, "machine", { required: true }));
    if (!target) throw notFound("machine");
    const owner = t.owner_machine ? this.machineByName(t.owner_machine) : null;
    const ownerAlive = owner && Date.now() - owner.last_seen < ONLINE_MS;
    if (!ownerAlive || owner.name === target.name) {
      // Owner is absent/offline and cannot write a summary: move the thread right away.
      this.sql.exec("UPDATE threads SET pending_owner = ? WHERE id = ?", target.name, threadId);
      const session_generation = this.bumpGeneration(threadId);
      this.log("operator", "thread.transferred", { thread_id: threadId, to: target.name, session_generation, immediate: true }, "threads");
      this.taskAvailable();
    } else {
      this.sql.exec("UPDATE threads SET pending_owner = ? WHERE id = ?", target.name, threadId);
      this.requestRotation("operator", threadId, `transfer to ${target.name}`);
    }
    return toThread(this.thread(threadId));
  }

  // ==== tasks ===================================================================

  private task(id: string): Row {
    const t = this.one("SELECT * FROM tasks WHERE id = ?", id);
    if (!t) throw notFound("task");
    return t;
  }
  private listTasks(f: Row): Task[] {
    const where: string[] = [];
    const params: unknown[] = [];
    for (const k of ["thread_id", "status", "assignee"]) {
      if (typeof f[k] === "string" && f[k]) { where.push(`${k} = ?`); params.push(f[k]); }
    }
    if (typeof f.status === "string" && f.status && !TASK_STATUSES.includes(f.status)) throw bad("unknown status");
    return this.q(`SELECT * FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at LIMIT 1000`, ...params).map(toTask);
  }
  private createTask(actor: string, body: Row): Task {
    const thread = this.thread(str(body, "thread_id", { required: true }));
    if (thread.status !== "active") throw new ApiError(409, "thread_closed", "thread is not active");
    const deps = [...new Set(strList(body, "depends_on"))];
    for (const d of deps) if (!this.one("SELECT 1 AS x FROM tasks WHERE id = ?", d)) throw bad(`depends_on: task ${d} does not exist`);
    const assignee = body.assignee == null || body.assignee === "" ? null : str(body, "assignee");
    if (assignee && !this.machineByName(assignee)) throw bad(`assignee: machine '${assignee}' does not exist`);
    const id = newId("t");
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO tasks (id, thread_id, title, spec, acceptance, assignee, depends_on, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, thread.id, str(body, "title", { required: true, max: MAX_TITLE }), str(body, "spec", { max: MAX_TEXT }),
      str(body, "acceptance", { max: MAX_TEXT }), assignee, JSON.stringify(deps), now, now,
    );
    this.log(actor, "task.created", { task_id: id, thread_id: thread.id, assignee }, "tasks");
    this.taskAvailable();
    return toTask(this.task(id));
  }
  private taskContext(id: string) {
    const task = this.task(id);
    return { task: toTask(task), thread: toThread(this.thread(task.thread_id)), memory: this.threadMemory(task.thread_id) };
  }
  private depsDone(task: Row): boolean {
    const deps = parseJson<string[]>(task.depends_on, []);
    return deps.every((d) => this.one("SELECT status FROM tasks WHERE id = ?", d)?.status === "done");
  }
  /** null = may claim; otherwise why the machine gets `task: null`. */
  private claimBlocked(actor: Actor & { kind: "machine" }): string | null {
    const m = this.one("SELECT paused FROM machines WHERE id = ?", actor.id);
    if (!m || m.paused) return "paused";
    const n = this.one("SELECT COUNT(*) AS n FROM events WHERE type = 'task.claimed' AND actor = ? AND ts > ?", actor.name, Date.now() - HOUR)!.n;
    return n >= MAX_CLAIMS_PER_HOUR ? "rate_limited" : null;
  }
  /**
   * The atomic claim: one conditional UPDATE. The DO runs this synchronously, so
   * of two racing machines exactly one sees a row come back.
   */
  private tryClaim(actor: Actor & { kind: "machine" }, taskId: string): boolean {
    const now = Date.now();
    const won = this.q(
      `UPDATE tasks SET status = 'claimed', assignee = ?, claimed_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending' AND (assignee IS NULL OR assignee = ?) RETURNING id, thread_id`,
      actor.name, now, now, taskId, actor.name,
    );
    if (won.length !== 1) return false;
    this.sql.exec("UPDATE threads SET owner_machine = ?, updated_at = ? WHERE id = ? AND owner_machine IS NULL", actor.name, now, won[0]!.thread_id);
    this.sql.exec("UPDATE machines SET current_task = ?, last_seen = ? WHERE id = ?", taskId, now, actor.id);
    this.log(actor.name, "task.claimed", { task_id: taskId, thread_id: won[0]!.thread_id }, "tasks");
    return true;
  }
  private claimBest(actor: Actor & { kind: "machine" }) {
    const blocked = this.claimBlocked(actor);
    if (blocked) return { task: null, reason: blocked };
    const candidates = this.q(
      `SELECT t.* FROM tasks t JOIN threads th ON th.id = t.thread_id
       WHERE t.status = 'pending' AND th.status = 'active' AND (t.assignee IS NULL OR t.assignee = ?)
       ORDER BY CASE WHEN th.owner_machine = ? THEN 0 WHEN th.owner_machine IS NULL THEN 1 ELSE 2 END,
                CASE WHEN t.assignee = ? THEN 0 ELSE 1 END, t.created_at, t.rowid`,
      actor.name, actor.name, actor.name,
    );
    for (const c of candidates) {
      if (!this.depsDone(c)) continue;
      if (this.tryClaim(actor, c.id)) return this.taskContext(c.id);
    }
    return { task: null };
  }
  private claimOne(actor: Actor & { kind: "machine" }, taskId: string) {
    const t = this.task(taskId);
    if (t.status !== "pending") throw new ApiError(409, "already_claimed", `task is ${t.status}`, { status: t.status, assignee: t.assignee ?? null });
    if (t.assignee && t.assignee !== actor.name) throw new ApiError(409, "already_claimed", `task is assigned to ${t.assignee}`, { status: t.status, assignee: t.assignee });
    if (!this.depsDone(t)) throw new ApiError(409, "not_claimable", "dependencies are not done");
    const blocked = this.claimBlocked(actor);
    if (blocked) return { task: null, reason: blocked };
    if (!this.tryClaim(actor, taskId)) throw new ApiError(409, "already_claimed");
    return this.taskContext(taskId);
  }
  private requireAssignee(actor: Actor, t: Row) {
    if (t.assignee !== actor.name) throw new ApiError(403, "not_assignee", `task is assigned to ${t.assignee ?? "nobody"}`);
  }
  private reportResult(actor: Actor & { kind: "machine" }, taskId: string, body: Row) {
    const t = this.task(taskId);
    this.requireAssignee(actor, t);
    const auto = body.auto === true;
    // The runner's automatic fallback never overwrites an explicit report and
    // never pulls a task out of `waiting` (it is parked on a question to the lead).
    if (auto && (t.reported || t.status === "waiting")) return { ok: true };
    if (!["claimed", "waiting", "review"].includes(t.status)) {
      throw new ApiError(409, "invalid_status", `cannot report a task that is ${t.status}`);
    }
    const result = str(body, "result", { required: true, max: MAX_TEXT });
    const branch = body.branch == null ? t.branch : str(body, "branch", { max: 300 });
    const files = strList(body, "files", 2000);
    const questions = strList(body, "questions", 50);
    this.sql.exec(
      "UPDATE tasks SET status = 'review', reported = 1, result = ?, branch = ?, files = ?, questions = ?, updated_at = ? WHERE id = ?",
      result, branch ?? null, JSON.stringify(files), JSON.stringify(questions), Date.now(), taskId,
    );
    this.sql.exec("UPDATE machines SET current_task = NULL WHERE id = ? AND current_task = ?", actor.id, taskId);
    this.log(actor.name, "task.reported", { task_id: taskId, auto, branch: branch ?? null }, "tasks");
    if (!t.reported) {
      this.sql.exec("UPDATE threads SET tasks_since_rotation = tasks_since_rotation + 1 WHERE id = ?", t.thread_id);
      const th = this.thread(t.thread_id);
      if (th.tasks_since_rotation >= ROTATE_AFTER_TASKS && !th.rotate_requested) {
        this.requestRotation("system", t.thread_id, `${ROTATE_AFTER_TASKS} tasks reported`);
      }
    }
    this.insertMessage("system", "lead", `Task ${taskId} "${t.title}" was reported by ${actor.name} and is waiting for review.` +
      (questions.length ? ` Open questions: ${questions.join(" | ")}` : ""), taskId);
    return { ok: true };
  }
  private failTask(actor: Actor & { kind: "machine" }, taskId: string, body: Row) {
    const t = this.task(taskId);
    this.requireAssignee(actor, t);
    if (!["claimed", "waiting"].includes(t.status)) throw new ApiError(409, "invalid_status", `cannot fail a task that is ${t.status}`);
    const error = str(body, "error", { max: 4000, def: "unknown error" });
    const attempts = t.attempts + 1;
    const status = attempts >= MAX_ATTEMPTS ? "failed" : "pending";
    const notes = [t.review_notes, `Attempt ${attempts} failed on ${actor.name}: ${error}`].filter(Boolean).join("\n\n").slice(-MAX_TEXT);
    this.sql.exec(
      "UPDATE tasks SET status = ?, attempts = ?, assignee = NULL, review_notes = ?, updated_at = ? WHERE id = ?",
      status, attempts, notes, Date.now(), taskId,
    );
    this.sql.exec("UPDATE machines SET current_task = NULL WHERE id = ? AND current_task = ?", actor.id, taskId);
    this.log(actor.name, "task.failed", { task_id: taskId, attempts, status, error: error.slice(0, 500) }, "tasks");
    if (status === "pending") this.taskAvailable();
    else this.insertMessage("system", "lead", `Task ${taskId} "${t.title}" failed ${attempts} times and was stopped. Last error: ${error.slice(0, 500)}`, taskId);
    return { status };
  }
  private reviewTask(actor: string, taskId: string, verdict: unknown, notes: string) {
    const t = this.task(taskId);
    if (verdict !== "accept" && verdict !== "return") throw bad("verdict must be 'accept' or 'return'");
    if (verdict === "accept") {
      if (t.status !== "review") throw new ApiError(409, "invalid_status", `only a task in review can be accepted (it is ${t.status})`);
      this.sql.exec("UPDATE tasks SET status = 'done', review_notes = COALESCE(NULLIF(?, ''), review_notes), updated_at = ? WHERE id = ?", notes, Date.now(), taskId);
      this.log(actor, "task.accepted", { task_id: taskId }, "tasks");
      this.taskAvailable(); // dependants may be unblocked
    } else {
      this.returnTask(actor, t, notes);
    }
    return { task: toTask(this.task(taskId)) };
  }
  /** Back to `pending` with notes; the assignee is kept so the same session continues. */
  private returnTask(actor: string, t: Row, notes: string) {
    if (["done", "cancelled"].includes(t.status)) throw new ApiError(409, "invalid_status", `task is ${t.status}`);
    this.sql.exec(
      "UPDATE tasks SET status = 'pending', reported = 0, review_notes = COALESCE(NULLIF(?, ''), review_notes), updated_at = ? WHERE id = ?",
      notes, Date.now(), t.id,
    );
    this.log(actor, "task.returned", { task_id: t.id }, "tasks");
    this.taskAvailable();
  }
  private adminPatchTask(taskId: string, body: Row) {
    const t = this.task(taskId);
    const notes = str(body, "notes", { max: MAX_TEXT });
    switch (body.action) {
      case "cancel":
        if (t.status === "done") throw new ApiError(409, "invalid_status", "task is already done");
        this.sql.exec("UPDATE tasks SET status = 'cancelled', review_notes = COALESCE(NULLIF(?, ''), review_notes), updated_at = ? WHERE id = ?", notes, Date.now(), taskId);
        this.sql.exec("UPDATE machines SET current_task = NULL WHERE current_task = ?", taskId);
        this.log("operator", "task.cancelled", { task_id: taskId }, "tasks");
        break;
      case "reassign": {
        if (["done", "cancelled"].includes(t.status)) throw new ApiError(409, "invalid_status", `task is ${t.status}`);
        const assignee = body.assignee == null || body.assignee === "" ? null : str(body, "assignee");
        if (assignee && !this.machineByName(assignee)) throw bad(`assignee: machine '${assignee}' does not exist`);
        this.sql.exec(
          "UPDATE tasks SET status = 'pending', assignee = ?, reported = 0, review_notes = COALESCE(NULLIF(?, ''), review_notes), updated_at = ? WHERE id = ?",
          assignee, notes, Date.now(), taskId,
        );
        this.sql.exec("UPDATE machines SET current_task = NULL WHERE current_task = ?", taskId);
        this.log("operator", "task.reassigned", { task_id: taskId, assignee }, "tasks");
        this.taskAvailable();
        break;
      }
      case "return":
        this.returnTask("operator", t, notes);
        break;
      default:
        throw bad("action must be 'cancel', 'reassign' or 'return'");
    }
    return toTask(this.task(taskId));
  }

  // ==== messages ================================================================

  private insertMessage(from: string, to: string, body: string, taskId: string | null) {
    const id = newId("msg");
    this.sql.exec("INSERT INTO messages (id, to_addr, from_addr, body, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, to, from, body, taskId, Date.now());
    if (to === "lead") {
      const l = this.lease();
      if (l.machine_id) this.send("m:" + l.machine_id, { type: "message" });
    } else {
      this.sendMachine(to, { type: "message" });
    }
    this.send("admin", { type: "changed", what: "messages" });
    return id;
  }
  private sendMessage(actor: Actor, body: Row) {
    const to = str(body, "to", { required: true, max: 100 });
    const text = str(body, "body", { required: true, max: MAX_MESSAGE });
    if (to !== "lead" && to !== "operator" && !this.machineByName(to)) throw new ApiError(404, "unknown_recipient", `no machine named '${to}'`);
    if (actor.kind === "machine") {
      const n = this.one("SELECT COUNT(*) AS n FROM messages WHERE from_addr = ? AND created_at > ?", actor.name, Date.now() - HOUR)!.n;
      if (n >= MAX_MESSAGES_PER_HOUR) throw new ApiError(429, "rate_limited", `limit of ${MAX_MESSAGES_PER_HOUR} messages per hour reached`);
    }
    const taskId = typeof body.task_id === "string" && body.task_id ? body.task_id : null;
    const id = this.insertMessage(actor.name, to, text, taskId);
    this.log(actor.name, "message.sent", { id, to, task_id: taskId }, "messages");

    // An answer from the lead (or the operator) resumes the recipient's waiting task(s).
    const isLead = actor.kind === "admin" || this.lease().machine_id === actor.id;
    if (isLead && to !== "lead" && to !== "operator") {
      const waiting = taskId
        ? this.q("SELECT * FROM tasks WHERE id = ? AND status = 'waiting' AND assignee = ?", taskId, to)
        : this.q("SELECT * FROM tasks WHERE status = 'waiting' AND assignee = ?", to);
      for (const t of waiting) {
        const notes = [t.review_notes, `Answer from ${actor.kind === "admin" ? "operator" : "lead"}: ${text}`].filter(Boolean).join("\n\n").slice(-MAX_TEXT);
        this.sql.exec("UPDATE tasks SET status = 'pending', review_notes = ?, updated_at = ? WHERE id = ? AND status = 'waiting'", notes, Date.now(), t.id);
        this.log(actor.name, "task.resumed", { task_id: t.id }, "tasks");
      }
      if (waiting.length) this.taskAvailable();
    }
    return { ok: true, id };
  }
  private askLead(actor: Actor & { kind: "machine" }, body: Row) {
    const t = this.task(str(body, "task_id", { required: true }));
    this.requireAssignee(actor, t);
    if (!["claimed", "waiting"].includes(t.status)) throw new ApiError(409, "invalid_status", `task is ${t.status}`);
    const question = str(body, "question", { required: true, max: MAX_MESSAGE });
    const n = this.one("SELECT COUNT(*) AS n FROM messages WHERE from_addr = ? AND created_at > ?", actor.name, Date.now() - HOUR)!.n;
    if (n >= MAX_MESSAGES_PER_HOUR) throw new ApiError(429, "rate_limited", `limit of ${MAX_MESSAGES_PER_HOUR} messages per hour reached`);
    const notes = [t.review_notes, `Question from ${actor.name}: ${question}`].filter(Boolean).join("\n\n").slice(-MAX_TEXT);
    this.sql.exec("UPDATE tasks SET status = 'waiting', review_notes = ?, updated_at = ? WHERE id = ?", notes, Date.now(), t.id);
    this.insertMessage(actor.name, "lead", `[task ${t.id} "${t.title}"] ${question}`, t.id);
    this.log(actor.name, "task.waiting", { task_id: t.id }, "tasks");
    return { ok: true, status: "waiting" };
  }
  private readInbox(actor: Actor & { kind: "machine" }) {
    const isLead = this.lease().machine_id === actor.id;
    const rows = this.q(
      `SELECT * FROM messages WHERE read_at IS NULL AND (to_addr = ? ${isLead ? "OR to_addr = 'lead'" : ""}) ORDER BY created_at LIMIT 100`,
      actor.name,
    );
    const now = Date.now();
    for (const r of rows) this.sql.exec("UPDATE messages SET read_at = ? WHERE id = ?", now, r.id);
    if (rows.length) this.log(actor.name, "message.read", { count: rows.length }, "messages");
    return {
      messages: rows.map((r) => ({ id: r.id, from: r.from_addr, to: r.to_addr, body: r.body, task_id: r.task_id ?? null, created_at: r.created_at })),
    };
  }

  // ==== memory ==================================================================

  private upsertMemory(by: string, scope: string, scopeId: string, key: string, content: string, tags: string[]): MemoryEntry {
    const existing = this.one("SELECT id FROM memory WHERE scope = ? AND scope_id = ? AND key = ?", scope, scopeId, key);
    const id = existing?.id ?? newId("mem");
    if (existing) {
      this.sql.exec("UPDATE memory SET content = ?, tags = ?, created_by = ?, created_at = ? WHERE id = ?", content, JSON.stringify(tags), by, Date.now(), id);
    } else {
      this.sql.exec(
        "INSERT INTO memory (id, scope, scope_id, key, content, tags, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, scope, scopeId, key, content, JSON.stringify(tags), by, Date.now(),
      );
    }
    return toMemory(this.one("SELECT * FROM memory WHERE id = ?", id)!);
  }
  private rejectSecrets(...texts: string[]) {
    const hit = looksLikeSecret(texts.join("\n"));
    if (hit) throw new ApiError(422, "secret_rejected", `content looks like it contains a secret (${hit}); secrets must not be stored in team memory`);
  }
  private remember(actor: Actor & { kind: "machine" }, body: Row) {
    const scope = str(body, "scope", { required: true });
    if (!["global", "thread", "machine"].includes(scope)) throw bad("scope must be 'global', 'thread' or 'machine'");
    let scopeId = str(body, "scope_id", { max: 100 });
    if (scope === "global") scopeId = "";
    if (scope === "machine" && !scopeId) scopeId = actor.name;
    if (scope === "thread") {
      if (!scopeId) throw bad("scope_id (thread id) is required for scope 'thread'");
      this.thread(scopeId);
    }
    const key = str(body, "key", { required: true, max: MAX_KEY });
    const content = str(body, "content", { required: true, max: MAX_MEMORY });
    const tags = strList(body, "tags", 20).map((t) => t.slice(0, 50));
    this.rejectSecrets(key, content, tags.join(" "));
    const entry = this.upsertMemory(actor.name, scope, scopeId, key, content, tags);
    this.log(actor.name, "memory.saved", { id: entry.id, scope, scope_id: scopeId || null, key }, "memory");
    return { entry };
  }
  private recall(f: Row): MemoryEntry[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (typeof f.scope === "string" && f.scope) { where.push("scope = ?"); params.push(f.scope); }
    if (typeof f.scope_id === "string" && f.scope_id) { where.push("scope_id = ?"); params.push(f.scope_id); }
    const query = typeof f.query === "string" ? f.query.trim() : typeof f.q === "string" ? f.q.trim() : "";
    for (const word of query.split(/\s+/).filter(Boolean).slice(0, 8)) {
      where.push("(key LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')");
      params.push(like(word), like(word), like(word));
    }
    const tags = Array.isArray(f.tags) ? f.tags.filter((t: unknown) => typeof t === "string") : [];
    for (const tag of tags.slice(0, 8)) { where.push("tags LIKE ? ESCAPE '\\'"); params.push(like(JSON.stringify(tag))); }
    return this.q(`SELECT * FROM memory ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT 50`, ...params).map(toMemory);
  }

  // ==== machine HTTP routes =====================================================

  private machineRoute(actor: Actor & { kind: "machine" }, method: string, seg: string[], query: Record<string, string>, body: Row): unknown {
    const r = `${method} ${seg[0] ?? ""}`;
    const id = seg[1];
    if (r === "POST heartbeat" && seg.length === 1) {
      this.touch(actor.id, "current_task" in body ? (body.current_task ?? null) : undefined);
      return { ok: true, paused: !!this.one("SELECT paused FROM machines WHERE id = ?", actor.id)!.paused };
    }
    if (r === "GET config" && seg.length === 1) return this.config(actor, query.role || "worker", query.thread_id || "");
    if (r === "GET state" && seg.length === 1) return this.state();
    if (seg[0] === "tasks") {
      if (method === "GET" && seg.length === 1) return { tasks: this.listTasks(query) };
      if (method === "POST" && seg.length === 2 && id === "claim") return this.claimBest(actor);
      if (method === "GET" && seg.length === 2) return this.taskContext(id!);
      if (method === "POST" && seg.length === 3 && seg[2] === "claim") return this.claimOne(actor, id!);
      if (method === "POST" && seg.length === 3 && seg[2] === "result") return this.reportResult(actor, id!, body);
      if (method === "POST" && seg.length === 3 && seg[2] === "fail") return this.failTask(actor, id!, body);
    }
    if (seg[0] === "threads") {
      if (method === "GET" && seg.length === 2) return toThread(this.thread(id!));
      if (method === "POST" && seg.length === 3 && seg[2] === "summary") return this.saveSummary(actor, id!, body);
    }
    if (seg[0] === "lead" && method === "POST" && seg.length === 2) {
      if (id === "take") return this.takeLead(actor, body.takeover === true);
      if (id === "heartbeat") return this.leadHeartbeat(actor, body.epoch);
      if (id === "release") return this.releaseLead(actor, body.epoch);
    }
    throw new ApiError(404, "not_found", `no route ${method} /api/${seg.join("/")}`);
  }

  // ==== admin HTTP routes =======================================================

  private adminRoute(method: string, seg: string[], query: Record<string, string>, body: Row): unknown {
    const admin: Actor = { kind: "admin", name: "operator" };
    const [res, id, sub] = seg;
    const n = seg.length;
    switch (res) {
      case "machines":
        if (method === "GET" && n === 1) return { machines: this.machines() };
        if (method === "DELETE" && n === 2) return this.deleteMachine(id!);
        if (method === "POST" && n === 3 && sub === "pause") {
          const m = this.one("SELECT * FROM machines WHERE id = ? OR name = ?", id, id);
          if (!m) throw notFound("machine");
          if (typeof body.paused !== "boolean") throw bad("'paused' (boolean) is required");
          this.sql.exec("UPDATE machines SET paused = ? WHERE id = ?", body.paused ? 1 : 0, m.id);
          this.log("operator", body.paused ? "machine.paused" : "machine.resumed", { machine: m.name }, "machines");
          this.send("m:" + m.id, { type: "paused", paused: body.paused });
          if (!body.paused) this.send("m:" + m.id, { type: "task_available" });
          return this.machineView(this.one("SELECT * FROM machines WHERE id = ?", m.id)!, this.lease().machine_id);
        }
        break;
      case "roles":
        if (method === "GET" && n === 1) return { roles: this.q("SELECT role, model, effort FROM roles ORDER BY role") };
        if (method === "PUT" && n === 2) {
          if (id !== "lead" && id !== "worker") throw bad("role must be 'lead' or 'worker'");
          const model = str(body, "model", { required: true, max: 100 });
          const effort = str(body, "effort", { required: true, max: 50 });
          this.sql.exec("INSERT INTO roles (role, model, effort) VALUES (?, ?, ?) ON CONFLICT (role) DO UPDATE SET model = excluded.model, effort = excluded.effort", id, model, effort);
          this.log("operator", "role.updated", { role: id, model, effort }, "roles");
          return { role: id, model, effort };
        }
        break;
      case "overrides":
        if (method === "GET" && n === 1) return { overrides: this.q("SELECT scope_type, scope_id, model, effort FROM overrides ORDER BY scope_type, scope_id") };
        if (method === "PUT" && n === 1) {
          const scope_type = str(body, "scope_type", { required: true });
          if (scope_type !== "machine" && scope_type !== "thread") throw bad("scope_type must be 'machine' or 'thread'");
          const scope_id = str(body, "scope_id", { required: true, max: 100 });
          const model = str(body, "model", { required: true, max: 100 });
          const effort = str(body, "effort", { required: true, max: 50 });
          this.sql.exec(
            "INSERT INTO overrides (scope_type, scope_id, model, effort) VALUES (?, ?, ?, ?) ON CONFLICT (scope_type, scope_id) DO UPDATE SET model = excluded.model, effort = excluded.effort",
            scope_type, scope_id, model, effort,
          );
          this.log("operator", "override.set", { scope_type, scope_id, model, effort }, "overrides");
          return { scope_type, scope_id, model, effort };
        }
        if (method === "DELETE" && n === 3) {
          this.sql.exec("DELETE FROM overrides WHERE scope_type = ? AND scope_id = ?", id, sub);
          this.log("operator", "override.deleted", { scope_type: id, scope_id: sub }, "overrides");
          return { ok: true };
        }
        break;
      case "tasks":
        if (method === "GET" && n === 1) return { tasks: this.listTasks(query) };
        if (method === "POST" && n === 1) return this.createTask("operator", body);
        if (method === "GET" && n === 2) return this.taskContext(id!);
        if (method === "PATCH" && n === 2) return this.adminPatchTask(id!, body);
        break;
      case "threads":
        if (method === "GET" && n === 1) return { threads: this.q("SELECT * FROM threads ORDER BY created_at").map(toThread) };
        if (method === "POST" && n === 1) return this.createThread("operator", body);
        if (method === "GET" && n === 2) return toThread(this.thread(id!));
        if (method === "POST" && n === 3 && sub === "restart") return this.restartThread(id!);
        if (method === "POST" && n === 3 && sub === "transfer") return this.transferThread(id!, body);
        break;
      case "memory":
        if (method === "GET" && n === 1) return { entries: this.recall(query) };
        if (method === "PUT" && n === 2) {
          const m = this.one("SELECT * FROM memory WHERE id = ?", id);
          if (!m) throw notFound("memory entry");
          const content = str(body, "content", { required: true, max: MAX_MEMORY });
          const tags = body.tags === undefined ? parseJson<string[]>(m.tags, []) : strList(body, "tags", 20);
          this.rejectSecrets(content, tags.join(" "));
          this.sql.exec("UPDATE memory SET content = ?, tags = ? WHERE id = ?", content, JSON.stringify(tags), id);
          this.log("operator", "memory.edited", { id }, "memory");
          return toMemory(this.one("SELECT * FROM memory WHERE id = ?", id)!);
        }
        if (method === "DELETE" && n === 2) {
          this.sql.exec("DELETE FROM memory WHERE id = ?", id);
          this.log("operator", "memory.deleted", { id }, "memory");
          return { ok: true };
        }
        break;
      case "events":
        if (method === "GET" && n === 1) {
          const limit = Math.min(Math.max(parseInt(query.limit || "100", 10) || 100, 1), 1000);
          return {
            events: this.q("SELECT id, ts, actor, type, payload FROM events ORDER BY id DESC LIMIT ?", limit)
              .map((e) => ({ ...e, payload: parseJson<Row>(e.payload, {}) })),
          };
        }
        break;
      case "decisions":
        if (method === "GET" && n === 1) return { decisions: this.q("SELECT epoch, text, created_at FROM decisions ORDER BY id DESC LIMIT 500") };
        break;
      case "messages":
        if (method === "GET" && n === 1) {
          return {
            messages: this.q("SELECT * FROM messages ORDER BY created_at DESC LIMIT 300").map((r) => ({
              id: r.id, to: r.to_addr, from: r.from_addr, body: r.body, task_id: r.task_id ?? null, created_at: r.created_at, read_at: r.read_at ?? null,
            })),
          };
        }
        if (method === "POST" && n === 1) return this.sendMessage(admin, body);
        break;
      case "state":
        if (method === "GET" && n === 1) return this.state();
        break;
    }
    throw new ApiError(404, "not_found", `no route ${method} /api/admin/${seg.join("/")}`);
  }

  /** The Worker generates the token and passes its hash; only the hash is stored. */
  async createMachineWithHash(name: unknown, token: string, tokenHash: string): Promise<RpcResult> {
    return this.run(() => {
      if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(name) || RESERVED_NAMES.has(name.toLowerCase())) {
        throw bad("name must be 1-40 characters [A-Za-z0-9_.-] and not a reserved word");
      }
      if (this.machineByName(name)) throw new ApiError(409, "name_taken", `machine '${name}' already exists`);
      const id = newId("m");
      this.sql.exec("INSERT INTO machines (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)", id, name, tokenHash, Date.now());
      this.log("operator", "machine.created", { id, name }, "machines");
      return { id, name, token };
    });
  }
  private deleteMachine(idOrName: string) {
    const m = this.one("SELECT * FROM machines WHERE id = ? OR name = ?", idOrName, idOrName);
    if (!m) throw notFound("machine");
    const now = Date.now();
    this.sql.exec("DELETE FROM machines WHERE id = ?", m.id);
    this.sql.exec("UPDATE lead_lease SET machine_id = NULL, expires_at = 0 WHERE id = 1 AND machine_id = ?", m.id);
    this.sql.exec("UPDATE tasks SET status = 'pending', assignee = NULL, updated_at = ? WHERE assignee = ? AND status IN ('claimed', 'waiting')", now, m.name);
    this.sql.exec("UPDATE tasks SET assignee = NULL, updated_at = ? WHERE assignee = ? AND status = 'pending'", now, m.name);
    // Its local sessions are gone with it: threads it owned start a fresh generation.
    this.sql.exec(
      "UPDATE threads SET owner_machine = NULL, session_generation = session_generation + 1, rotate_requested = 0, tasks_since_rotation = 0, updated_at = ? WHERE owner_machine = ?",
      now, m.name,
    );
    this.sql.exec("UPDATE threads SET pending_owner = NULL WHERE pending_owner = ?", m.name);
    this.sql.exec("DELETE FROM overrides WHERE scope_type = 'machine' AND scope_id IN (?, ?)", m.name, m.id);
    for (const ws of this.ctx.getWebSockets("m:" + m.id)) {
      try { ws.close(4401, "machine removed"); } catch { /* ignore */ }
    }
    this.log("operator", "machine.deleted", { id: m.id, name: m.name }, "machines");
    this.taskAvailable();
    return { ok: true };
  }

  // ==== MCP tools ===============================================================

  private toolCall(actor: Actor & { kind: "machine" }, name: string, a: Row): unknown {
    switch (name) {
      case "take_lead": return this.takeLead(actor, a.takeover === true);
      case "release_lead": return this.releaseLead(actor, a.epoch);
      case "get_state": return this.state();
      case "update_plan": {
        this.requireLead(actor, a.epoch);
        const plan = str(a, "plan_md", { required: true, max: MAX_TEXT });
        const summary = str(a, "summary_md", { max: MAX_TEXT });
        this.sql.exec("UPDATE state SET plan_md = ?, summary_md = ?, updated_at = ? WHERE id = 1", plan, summary, Date.now());
        this.log(actor.name, "plan.updated", { epoch: a.epoch }, "state");
        return { ok: true };
      }
      case "log_decision": {
        this.requireLead(actor, a.epoch);
        const text = str(a, "text", { required: true, max: MAX_MESSAGE });
        this.sql.exec("INSERT INTO decisions (epoch, text, created_at) VALUES (?, ?, ?)", a.epoch, text, Date.now());
        this.log(actor.name, "decision.logged", { epoch: a.epoch }, "decisions");
        return { ok: true };
      }
      case "create_thread": this.requireLead(actor, a.epoch); return { thread: this.createThread(actor.name, a) };
      case "create_task": this.requireLead(actor, a.epoch); return { task: this.createTask(actor.name, a) };
      case "list_tasks": return { tasks: this.listTasks(a) };
      case "review_task":
        this.requireLead(actor, a.epoch);
        return this.reviewTask(actor.name, str(a, "task_id", { required: true }), a.verdict, str(a, "notes", { max: MAX_TEXT }));
      case "get_task_context": return this.taskContext(str(a, "task_id", { required: true }));
      case "report_result": return this.reportResult(actor, str(a, "task_id", { required: true }), { ...a, auto: false });
      case "ask_lead": return this.askLead(actor, a);
      case "send_message": return this.sendMessage(actor, a);
      case "read_inbox": return this.readInbox(actor);
      case "remember": return this.remember(actor, a);
      case "recall": return { memory: this.recall(a) };
      case "list_machines": return { machines: this.machines(), lead: this.leadView() };
    }
    throw new ApiError(404, "unknown_tool", `no tool named '${name}'`);
  }
}
