import type { ChildProcess } from 'node:child_process';
import WebSocket from 'ws';
import { Api, type MemoryEntry, type Task, type Thread } from './api.js';
import type { RunnerConfig } from './config.js';
import { runClaude, type ClaudeRun } from './claude.js';
import { ensureWorktree } from './git.js';
import { SessionStore } from './sessions.js';

export type WorkerOptions = {
  config: RunnerConfig;
  api?: Api;
  sessions?: SessionStore;
  log?: (msg: string) => void;
  pollMs?: number;        // default 10 s
  heartbeatMs?: number;   // default 30 s
  useWebSocket?: boolean; // default true
};

const HANDOFF_PROMPT = [
  'This session for the thread is being rotated: the next task will start in a brand-new session',
  '(possibly on another machine) that sees none of this conversation.',
  'Write the thread handoff summary now: what the thread is for, what has been done (branches, key files),',
  'decisions and their reasons, conventions and gotchas discovered, and what remains open.',
  'Do not change any files and do not call team tools. Reply with the summary text only.',
].join(' ');

const MAX_ERR = 4000;

export function buildTaskPrompt(task: Task, branch: string, fresh: { thread: Thread; memory: MemoryEntry[] } | null): string {
  const parts: string[] = [];
  if (fresh) {
    const { thread, memory } = fresh;
    parts.push(`# Thread: ${thread.title} (${thread.id})`, `Goal: ${thread.goal}`);
    if (thread.summary?.trim()) parts.push(`## Thread summary (handoff from the previous session)\n${thread.summary.trim()}`);
    if (memory.length) {
      parts.push('## Thread memory\n' + memory.map((m) => `- [${m.scope}] ${m.key}: ${m.content}`).join('\n'));
    }
  }
  parts.push(
    `# Task ${task.id}: ${task.title}`,
    `Task ID: ${task.id}`,
    `Branch: ${branch} (you are already in this thread's worktree)`,
    `## Spec\n${task.spec}`,
    `## Acceptance criteria\n${task.acceptance}`,
  );
  if (task.review_notes?.trim()) {
    parts.push(`## Review notes (this task was returned or answered by the lead)\n${task.review_notes.trim()}`);
  }
  if (task.attempts > 0) parts.push(`Note: previous attempts at this task: ${task.attempts}.`);
  parts.push(`When done, call report_result with task_id "${task.id}". If something is unclear, call ask_lead.`);
  return parts.join('\n\n');
}

export class Worker {
  readonly api: Api;
  readonly sessions: SessionStore;
  private readonly cfg: RunnerConfig;
  private readonly log: (msg: string) => void;
  private readonly pollMs: number;
  private readonly heartbeatMs: number;
  private readonly useWs: boolean;

  private paused = false;
  private stopping = false;
  private currentTask: string | null = null;
  private child: ChildProcess | null = null;
  private busy: Promise<void> | null = null;
  private again = false;
  private pendingRotations = new Set<string>();
  private rotateFailures = new Map<string, number>();
  private ws: WebSocket | null = null;
  private wsBackoff = 1000;
  private timers: NodeJS.Timeout[] = [];
  private wsTimer: NodeJS.Timeout | undefined;

  constructor(o: WorkerOptions) {
    this.cfg = o.config;
    this.api = o.api ?? new Api(o.config.url, o.config.token);
    this.sessions = o.sessions ?? new SessionStore(o.config.sessionsFile);
    this.log = o.log ?? ((m) => console.log(`[${new Date().toISOString()}] ${m}`));
    this.pollMs = o.pollMs ?? 10_000;
    this.heartbeatMs = o.heartbeatMs ?? 30_000;
    this.useWs = o.useWebSocket ?? true;
  }

  start(): void {
    this.log(`worker ${this.cfg.machine} started; server ${this.cfg.url}; repo ${this.cfg.repo}`);
    if (this.useWs) this.connectWs();
    this.timers.push(setInterval(() => void this.heartbeat(), this.heartbeatMs));
    this.timers.push(setInterval(() => this.kick(), this.pollMs));
    void this.heartbeat().then(() => this.kick());
  }

  /** Clean shutdown: stop timers and the socket, kill only our own child, wait for the loop to settle. */
  async stop(): Promise<void> {
    if (this.stopping) return this.busy ?? undefined;
    this.stopping = true;
    this.timers.forEach(clearInterval);
    clearTimeout(this.wsTimer);
    try { this.ws?.close(); } catch { /* ignore */ }
    this.child?.kill('SIGTERM');
    await this.busy;
  }

  /** Request a pass of the loop; coalesces while one is running. Resolves when the worker is idle again. */
  kick(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return this.busy;
    }
    this.busy = (async () => {
      try {
        do {
          this.again = false;
          await this.drain();
        } while (this.again && !this.stopping);
      } catch (e) {
        this.log(`loop error: ${(e as Error).message}`);
      } finally {
        this.busy = null;
      }
    })();
    return this.busy;
  }

  // ---- loop ----

  private async drain(): Promise<void> {
    for (;;) {
      if (this.stopping) return;
      for (const threadId of [...this.pendingRotations]) {
        this.pendingRotations.delete(threadId);
        await this.rotate(threadId);
        if (this.stopping) return;
      }
      if (this.paused) return;
      const claim = await this.api.claim();
      if (!claim.task) return;
      await this.runTask(claim.task, claim.thread, claim.memory);
    }
  }

  private async runTask(task: Task, thread?: Thread, memory?: MemoryEntry[]): Promise<void> {
    this.currentTask = task.id;
    this.log(`claimed task ${task.id} "${task.title}" (thread ${task.thread_id})`);
    void this.heartbeat();
    try {
      if (!thread || !memory) {
        const ctx = await this.api.task(task.id);
        thread = ctx.thread;
        memory = ctx.memory;
      }
      // A rotation asked for before this task: hand off the old session first, then start fresh.
      if (thread.rotate_requested && this.sessions.get(thread.id)) {
        const rotated = await this.rotate(thread.id, thread);
        if (this.stopping) throw new Error('runner shutting down');
        if (rotated) {
          const ctx = await this.api.task(task.id);
          thread = ctx.thread;
          memory = ctx.memory;
        }
      }

      const wt = await ensureWorktree(this.cfg, thread.id);
      wt.warnings.forEach((w) => this.log(`git warning: ${w}`));
      const mc = await this.api.config('worker', thread.id);

      let local = this.sessions.get(thread.id);
      if (local && thread.session_generation > local.generation) {
        this.log(`thread ${thread.id}: server generation ${thread.session_generation} > local ${local.generation}, starting a fresh session`);
        this.sessions.delete(thread.id);
        local = undefined;
      }
      const threadMemory = memory.filter((m) => m.scope !== 'thread' || m.scope_id === thread!.id);
      const prompt = buildTaskPrompt(task, wt.branch, local ? null : { thread, memory: threadMemory });

      const run = await this.launch(prompt, local?.session_id, mc.model, mc.effort, wt.path, task.id);

      if (run.sessionId) {
        this.sessions.set(thread.id, {
          session_id: run.sessionId,
          generation: thread.session_generation,
          tasks_done: local?.tasks_done ?? 0,
        });
      } else if (local && /no conversation found/i.test(run.stderr + run.stdout)) {
        this.log(`thread ${thread.id}: session ${local.session_id} no longer exists locally, dropping it`);
        this.sessions.delete(thread.id);
      }

      const failure = describeFailure(run, this.cfg.taskTimeoutMs, this.stopping);
      if (failure) {
        this.log(`task ${task.id} failed: ${failure.split('\n')[0]}`);
        const r = await this.api.fail(task.id, failure.slice(0, MAX_ERR));
        this.log(`task ${task.id} -> ${r.status}`);
        return;
      }

      const saved = this.sessions.get(thread.id);
      if (saved) this.sessions.set(thread.id, { ...saved, tasks_done: saved.tasks_done + 1 });

      const after = await this.api.task(task.id);
      if (!after.task.reported && after.task.status === 'claimed') {
        await this.api.result(task.id, {
          result: run.resultText?.trim() || '(claude produced no final text)',
          branch: wt.branch,
          auto: true,
        });
        this.log(`task ${task.id}: no report_result from claude, posted the final text as an auto result`);
      } else {
        this.log(`task ${task.id} finished (status ${after.task.status}, reported ${after.task.reported})`);
      }
      // The server sets rotate_requested after N reported tasks; check with fresh thread state.
      const latest = after.task.reported ? after.thread : await this.api.thread(thread.id).catch(() => after.thread);
      if (latest.rotate_requested && this.sessions.get(thread.id) && !this.stopping) {
        await this.rotate(thread.id, latest);
      }
    } catch (e) {
      const msg = `runner error: ${(e as Error).message}`;
      this.log(`task ${task.id}: ${msg}`);
      await this.api.fail(task.id, msg.slice(0, MAX_ERR)).catch((e2) =>
        this.log(`task ${task.id}: could not report failure: ${(e2 as Error).message}`));
    } finally {
      this.currentTask = null;
      void this.heartbeat();
    }
  }

  /** One last --resume turn asking for a handoff summary, then POST it and drop the local session. */
  private async rotate(threadId: string, known?: Thread): Promise<boolean> {
    const local = this.sessions.get(threadId);
    if (!local) return false;
    try {
      const thread = known ?? (await this.api.thread(threadId));
      if (thread.session_generation > local.generation) {
        this.sessions.delete(threadId); // already rotated elsewhere
        return true;
      }
      this.log(`thread ${threadId}: rotating session ${local.session_id}, asking for a handoff summary`);
      const wt = await ensureWorktree(this.cfg, threadId);
      const mc = await this.api.config('worker', threadId);
      const run = await this.launch(HANDOFF_PROMPT, local.session_id, mc.model, mc.effort, wt.path, null);
      if (this.stopping) return false;
      const failure = describeFailure(run, this.cfg.taskTimeoutMs, false);
      let summary = run.resultText?.trim();
      if (failure || !summary) {
        const n = (this.rotateFailures.get(threadId) ?? 0) + 1;
        this.rotateFailures.set(threadId, n);
        const gone = /no conversation found/i.test(run.stderr + run.stdout);
        this.log(`thread ${threadId}: handoff turn failed (${n}): ${(failure ?? 'empty summary').split('\n')[0]}`);
        if (n < 2 && !gone) return false; // retry on the next occasion
        summary = thread.summary; // give up: keep the previous summary so the thread is not stuck
      }
      const r = await this.api.summary(threadId, summary);
      this.sessions.delete(threadId);
      this.rotateFailures.delete(threadId);
      this.log(`thread ${threadId}: summary stored, generation is now ${r.session_generation}`);
      return true;
    } catch (e) {
      this.log(`thread ${threadId}: rotation error: ${(e as Error).message}`);
      return false;
    }
  }

  private async launch(prompt: string, resume: string | undefined, model: string, effort: string, cwd: string, taskId: string | null): Promise<ClaudeRun> {
    const args = ['-p', prompt];
    if (resume) args.push('--resume', resume);
    args.push('--model', model, '--agent', 'team:worker', '--output-format', 'json', ...this.cfg.claudeExtraArgs);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TEAM_URL: this.cfg.url,
      TEAM_TOKEN: this.cfg.token,
      TEAM_MACHINE: this.cfg.machine,
      CLAUDE_CODE_EFFORT_LEVEL: effort,
    };
    delete env.TEAM_EPOCH;
    if (taskId) env.TEAM_TASK_ID = taskId;
    else delete env.TEAM_TASK_ID;
    this.log(`launching claude (${resume ? `resume ${resume}` : 'new session'}, model ${model}, effort ${effort}) in ${cwd}`);
    try {
      return await runClaude({
        bin: this.cfg.claudeBin, args, cwd, env, timeoutMs: this.cfg.taskTimeoutMs,
        onSpawn: (c) => { this.child = c; if (this.stopping) c.kill('SIGTERM'); },
      });
    } finally {
      this.child = null;
    }
  }

  // ---- heartbeat & socket ----

  private async heartbeat(): Promise<void> {
    if (this.stopping) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ type: 'heartbeat', current_task: this.currentTask })); } catch { /* reconnects */ }
    }
    try {
      const r = await this.api.heartbeat(this.currentTask);
      this.setPaused(r.paused === true);
    } catch (e) {
      this.log(`heartbeat failed: ${(e as Error).message}`);
    }
  }

  private setPaused(p: boolean): void {
    if (p === this.paused) return;
    this.paused = p;
    this.log(p ? 'paused by the server: not claiming new tasks' : 'resumed');
    if (!p) void this.kick();
  }

  private connectWs(): void {
    if (this.stopping) return;
    const url = this.cfg.url.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.cfg.token}` }, handshakeTimeout: 15_000 });
    this.ws = ws;
    let opened = false;
    ws.on('open', () => {
      opened = true;
      this.wsBackoff = 1000;
      this.log('websocket connected');
      ws.send(JSON.stringify({ type: 'heartbeat', current_task: this.currentTask }));
      void this.kick();
    });
    ws.on('message', (data) => {
      let msg: { type?: string; paused?: boolean; thread_id?: string };
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (msg.type === 'task_available') void this.kick();
      else if (msg.type === 'paused') this.setPaused(msg.paused === true);
      else if (msg.type === 'rotate_thread' && typeof msg.thread_id === 'string') {
        if (this.sessions.get(msg.thread_id)) {
          this.pendingRotations.add(msg.thread_id);
          void this.kick();
        }
      }
    });
    ws.on('error', (e) => { if (opened) this.log(`websocket error: ${e.message}`); });
    ws.on('close', () => {
      if (this.ws === ws) this.ws = null;
      if (this.stopping) return;
      const delay = this.wsBackoff * (0.75 + Math.random() * 0.5);
      if (opened) this.log(`websocket closed, reconnecting in ${Math.round(delay / 1000)} s (polling continues)`);
      this.wsBackoff = Math.min(this.wsBackoff * 2, 60_000);
      this.wsTimer = setTimeout(() => this.connectWs(), delay);
    });
  }
}

function describeFailure(run: ClaudeRun, timeoutMs: number, stopping: boolean): string | null {
  const tail = (run.stderr.trim() || run.resultText?.trim() || run.stdout.trim()).slice(-2000);
  if (run.timedOut) return `timeout: claude did not finish within ${Math.round(timeoutMs / 1000)} s\n${tail}`;
  if (stopping && (run.signal || run.code !== 0)) return `runner shut down while the task was running\n${tail}`;
  if (run.signal) return `claude was killed by ${run.signal}\n${tail}`;
  if (run.code !== 0) return `claude exited with code ${run.code}\n${tail}`;
  if (run.isError) return `claude reported an error\n${tail}`;
  return null;
}
