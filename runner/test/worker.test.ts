import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { MemoryEntry, Task, Thread } from '../src/api.js';
import type { RunnerConfig } from '../src/config.js';
import { runLead } from '../src/lead.js';
import { Worker } from '../src/worker.js';

const TOKEN = 'test-token';
const here = dirname(fileURLToPath(import.meta.url));
// Compiled tests live in dist/test; the fake claude source stays in test/.
const fakeSrc = [join(here, 'fake-claude.mjs'), join(here, '..', '..', 'test', 'fake-claude.mjs')].find(existsSync)!;

type Call = { argv: string[]; prompt: string; resume?: string; cwd: string; env: Record<string, string | null> };
type Req = { method: string; path: string; body: any };

// ---- fake server implementing the API.md endpoints the runner uses ----
class FakeServer {
  tasks = new Map<string, Task>();
  threads = new Map<string, Thread>();
  memory: MemoryEntry[] = [];
  queue: string[] = [];
  log: Req[] = [];
  paused = false;
  lead: { holder: string; epoch: number } | null = null;
  epoch = 0;
  sockets = new Set<WebSocket>();
  wsMessages: any[] = [];
  http!: Server;
  wss!: WebSocketServer;
  url = '';

  async start() {
    this.http = createServer((req, res) => void this.handle(req).then(
      ([status, body]) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); },
      (e) => { res.writeHead(500); res.end(JSON.stringify({ error: 'internal', message: String(e) })); }));
    this.wss = new WebSocketServer({ noServer: true });
    this.http.on('upgrade', (req, socket, head) => {
      if (req.url !== '/ws' || req.headers.authorization !== `Bearer ${TOKEN}`) return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws);
        ws.on('message', (d) => this.wsMessages.push(JSON.parse(String(d))));
        ws.on('close', () => this.sockets.delete(ws));
      });
    });
    await new Promise<void>((r) => this.http.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }
  async stop() {
    this.sockets.forEach((s) => s.terminate());
    await new Promise((r) => this.http.close(r));
  }
  broadcast(msg: unknown) { this.sockets.forEach((s) => s.send(JSON.stringify(msg))); }

  addThread(id: string, extra: Partial<Thread> = {}) {
    this.threads.set(id, { id, title: `Thread ${id}`, goal: `goal of ${id}`, owner_machine: null, session_generation: 0,
      rotate_requested: false, tasks_since_rotation: 0, summary: '', status: 'active', ...extra });
  }
  addTask(id: string, thread_id: string, spec = 'do the thing') {
    this.tasks.set(id, { id, thread_id, title: `Task ${id}`, spec, acceptance: 'it works', status: 'pending', assignee: null,
      depends_on: [], attempts: 0, result: null, branch: null, review_notes: null, reported: false, created_at: 1, updated_at: 1 });
    this.queue.push(id);
  }
  ctx(t: Task) {
    return { task: t, thread: this.threads.get(t.thread_id)!, memory: this.memory.filter((m) => m.scope_id === t.thread_id) };
  }
  calls(method: string, re: RegExp) { return this.log.filter((r) => r.method === method && re.test(r.path)); }

  private async handle(req: IncomingMessage): Promise<[number, unknown]> {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : undefined;
    const u = new URL(req.url!, 'http://x');
    const path = u.pathname;
    this.log.push({ method: req.method!, path: path + u.search, body });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return [401, { error: 'unauthorized', message: '' }];
    const m = (re: RegExp) => re.exec(path);
    let x: RegExpExecArray | null;

    if (req.method === 'POST' && path === '/api/heartbeat') return [200, { ok: true, paused: this.paused }];
    if (req.method === 'GET' && path === '/api/config') {
      return [200, u.searchParams.get('role') === 'lead' ? { model: 'fable', effort: 'medium' } : { model: 'opus', effort: 'high' }];
    }
    if (req.method === 'POST' && path === '/api/tasks/claim') {
      const id = this.paused ? undefined : this.queue.shift();
      if (!id) return [200, { task: null }];
      const t = this.tasks.get(id)!;
      t.status = 'claimed'; t.assignee = 'm1';
      return [200, this.ctx(t)];
    }
    if (req.method === 'GET' && (x = m(/^\/api\/tasks\/([^/]+)$/))) return [200, this.ctx(this.tasks.get(x[1]!)!)];
    if (req.method === 'POST' && (x = m(/^\/api\/tasks\/([^/]+)\/result$/))) {
      const t = this.tasks.get(x[1]!)!;
      Object.assign(t, { status: 'review', reported: true, result: body.result, branch: body.branch ?? null });
      return [200, { ok: true }];
    }
    if (req.method === 'POST' && (x = m(/^\/api\/tasks\/([^/]+)\/fail$/))) {
      const t = this.tasks.get(x[1]!)!;
      t.attempts++; t.status = t.attempts >= 3 ? 'failed' : 'pending';
      return [200, { status: t.status }];
    }
    if (req.method === 'GET' && (x = m(/^\/api\/threads\/([^/]+)$/))) return [200, this.threads.get(x[1]!)];
    if (req.method === 'POST' && (x = m(/^\/api\/threads\/([^/]+)\/summary$/))) {
      const th = this.threads.get(x[1]!)!;
      th.summary = body.summary; th.session_generation++; th.rotate_requested = false; th.tasks_since_rotation = 0;
      return [200, { session_generation: th.session_generation }];
    }
    if (req.method === 'POST' && path === '/api/lead/take') {
      if (this.lead) return [409, { error: 'lead_held', holder: this.lead.holder, expires_at: Date.now() + 60_000 }];
      this.lead = { holder: 'm1', epoch: ++this.epoch };
      return [200, { epoch: this.epoch, expires_at: Date.now() + 120_000 }];
    }
    if (req.method === 'POST' && path === '/api/lead/heartbeat') {
      return this.lead?.epoch === body.epoch ? [200, { expires_at: Date.now() + 120_000 }] : [409, { error: 'stale_epoch' }];
    }
    if (req.method === 'POST' && path === '/api/lead/release') {
      if (this.lead?.epoch === body.epoch) this.lead = null;
      return [200, { ok: true }];
    }
    return [404, { error: 'not_found', message: path }];
  }
}

// ---- fixtures ----
let root: string;
let srv: FakeServer;
let cfg: RunnerConfig;
let fakeDir: string;
const logs: string[] = [];

const calls = (): Call[] => {
  const f = join(fakeDir, 'calls.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Call) : [];
};
const makeWorker = (over: Partial<RunnerConfig> = {}, opts: { ws?: boolean; pollMs?: number } = {}) =>
  new Worker({ config: { ...cfg, ...over }, log: (m) => logs.push(m), useWebSocket: opts.ws ?? false,
    pollMs: opts.pollMs ?? 3_600_000, heartbeatMs: 3_600_000 });
const until = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
};

before(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'team-runner-test-'))); });
after(() => { rmSync(root, { recursive: true, force: true }); });

beforeEach(async () => {
  const dir = mkdtempSync(join(root, 'case-'));
  const repo = join(dir, 'repo');
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');

  fakeDir = join(dir, 'fake');
  execFileSync('mkdir', ['-p', fakeDir]);
  const bin = join(fakeDir, 'claude');
  copyFileSync(fakeSrc, bin);
  chmodSync(bin, 0o755);
  process.env.FAKE_CLAUDE_DIR = fakeDir;

  srv = new FakeServer();
  await srv.start();
  logs.length = 0;
  cfg = { url: srv.url, token: TOKEN, machine: 'm1', repo, worktreeRoot: join(dir, 'worktrees'), taskTimeoutMs: 20_000,
    claudeBin: bin, sessionsFile: join(dir, 'sessions.json'), remote: 'origin', claudeExtraArgs: [] };
});
afterEach(async () => { await srv.stop(); });

// ---- tests ----

test('claim -> run -> auto result; second task of the thread resumes the session', async () => {
  srv.addThread('t1', { summary: 'earlier summary' });
  srv.memory.push({ id: 'm', scope: 'thread', scope_id: 't1', key: 'style', content: 'use tabs', tags: [], created_by: 'lead', created_at: 1 });
  srv.addTask('a', 't1');
  srv.addTask('b', 't1');
  const w = makeWorker();
  await w.kick();

  const c = calls();
  assert.equal(c.length, 2);
  const wt = join(cfg.worktreeRoot, 't1');
  // first launch: new session
  assert.deepEqual(c[0]!.argv.slice(0, 1), ['-p']);
  assert.ok(!c[0]!.argv.includes('--resume'));
  assert.deepEqual(c[0]!.argv.slice(2), ['--model', 'opus', '--agent', 'team:worker', '--output-format', 'json']);
  assert.equal(c[0]!.cwd, wt);
  assert.deepEqual(c[0]!.env, { TEAM_TASK_ID: 'a', TEAM_EPOCH: null, CLAUDE_CODE_EFFORT_LEVEL: 'high', TEAM_MACHINE: 'm1' });
  assert.match(c[0]!.prompt, /Task ID: a/);
  assert.match(c[0]!.prompt, /it works/);
  assert.match(c[0]!.prompt, /earlier summary/);
  assert.match(c[0]!.prompt, /use tabs/);
  // second launch: resume s1, no thread preamble
  assert.deepEqual(c[1]!.argv.slice(2), ['--resume', 's1', '--model', 'opus', '--agent', 'team:worker', '--output-format', 'json']);
  assert.equal(c[1]!.env.TEAM_TASK_ID, 'b');
  assert.doesNotMatch(c[1]!.prompt, /earlier summary/);

  // worktree on branch team/t1
  assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: wt }).toString().trim(), 'team/t1');
  // auto results
  const results = srv.calls('POST', /\/result$/);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0]!.body, { result: 'ok', branch: 'team/t1', auto: true });
  assert.equal(srv.tasks.get('a')!.status, 'review');
  assert.equal(srv.tasks.get('b')!.status, 'review');
  assert.equal(srv.calls('POST', /\/fail$/).length, 0);
  // config fetched before each launch, with the thread id
  assert.deepEqual(srv.calls('GET', /^\/api\/config/).map((r) => r.path), Array(2).fill('/api/config?role=worker&thread_id=t1'));
  assert.deepEqual(JSON.parse(readFileSync(cfg.sessionsFile, 'utf8')), { t1: { session_id: 's1', generation: 0, tasks_done: 2 } });
});

test('server generation bump starts a fresh session with summary and memory', async () => {
  srv.addThread('t1');
  srv.addTask('a', 't1');
  const w = makeWorker();
  await w.kick();
  assert.equal(w.sessions.get('t1')!.session_id, 's1');

  const th = srv.threads.get('t1')!;
  th.session_generation = 1;
  th.summary = 'SUMMARY-FROM-ROTATION';
  srv.memory.push({ id: 'm', scope: 'thread', scope_id: 't1', key: 'k', content: 'MEMORY-NOTE', tags: [], created_by: 'x', created_at: 1 });
  srv.addTask('b', 't1');
  await w.kick();

  const c = calls();
  assert.equal(c.length, 2);
  assert.ok(!c[1]!.argv.includes('--resume'));
  assert.match(c[1]!.prompt, /SUMMARY-FROM-ROTATION/);
  assert.match(c[1]!.prompt, /MEMORY-NOTE/);
  assert.deepEqual(w.sessions.get('t1'), { session_id: 's2', generation: 1, tasks_done: 1 });
});

test('non-zero exit posts /fail and no result', async () => {
  srv.addThread('t1');
  srv.addTask('a', 't1', 'FAIL_ME');
  const w = makeWorker();
  await w.kick(); // fake server re-queues nothing, so one attempt
  const fails = srv.calls('POST', /\/fail$/);
  assert.equal(fails.length, 1);
  assert.equal(fails[0]!.path, '/api/tasks/a/fail');
  assert.match(fails[0]!.body.error, /exited with code 3/);
  assert.match(fails[0]!.body.error, /boom from fake claude/);
  assert.equal(srv.calls('POST', /\/result$/).length, 0);
  assert.equal(srv.tasks.get('a')!.attempts, 1);
  assert.equal(w.sessions.get('t1'), undefined);
});

test('timeout kills claude and posts /fail', async () => {
  srv.addThread('t1');
  srv.addTask('a', 't1', 'HANG_ME');
  const w = makeWorker({ taskTimeoutMs: 700 });
  await w.kick();
  const fails = srv.calls('POST', /\/fail$/);
  assert.equal(fails.length, 1);
  assert.match(fails[0]!.body.error, /^timeout/);
});

test('no auto result when claude already called report_result', async () => {
  srv.addThread('t1');
  srv.addTask('a', 't1', 'REPORT_ME');
  await makeWorker().kick();
  const results = srv.calls('POST', /\/result$/);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.body.auto, undefined);
  assert.equal(srv.tasks.get('a')!.result, 'reported by claude itself');
});

test('rotate_requested: handoff turn on the old session, summary posted, next task is fresh', async () => {
  srv.addThread('t1');
  srv.addTask('a', 't1');
  const w = makeWorker();
  await w.kick();
  srv.threads.get('t1')!.rotate_requested = true;
  srv.addTask('b', 't1');
  await w.kick();

  const c = calls();
  assert.equal(c.length, 3);
  assert.equal(c[1]!.resume, 's1');
  assert.match(c[1]!.prompt, /handoff summary/);
  assert.equal(c[1]!.env.TEAM_TASK_ID, null);
  const sums = srv.calls('POST', /\/summary$/);
  assert.equal(sums.length, 1);
  assert.deepEqual(sums[0]!.body, { summary: 'HANDOFF SUMMARY TEXT' });
  assert.ok(!c[2]!.argv.includes('--resume'));
  assert.match(c[2]!.prompt, /HANDOFF SUMMARY TEXT/);
  assert.deepEqual(w.sessions.get('t1'), { session_id: 's2', generation: 1, tasks_done: 1 });
});

test('paused from heartbeat: nothing is claimed', async () => {
  srv.addThread('t1');
  srv.addTask('a', 't1');
  srv.paused = true;
  const w = makeWorker({}, { pollMs: 50 });
  w.start();
  await until(() => srv.calls('POST', /^\/api\/heartbeat/).length > 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(srv.calls('POST', /^\/api\/tasks\/claim/).length, 0);
  assert.equal(calls().length, 0);
  await w.stop();
});

test('polling alone works when the socket is unavailable', async () => {
  srv.addThread('t1');
  const w = makeWorker({}, { pollMs: 50 });
  w.start();
  await until(() => srv.calls('POST', /^\/api\/tasks\/claim/).length >= 2);
  srv.addTask('a', 't1');
  await until(() => srv.tasks.get('a')!.status === 'review');
  await w.stop();
});

test('websocket: heartbeat sent, task_available and rotate_thread events handled', async () => {
  srv.addThread('t1');
  const w = makeWorker({}, { ws: true }); // poll interval is one hour: only the socket can trigger work
  w.start();
  await until(() => srv.sockets.size === 1 && srv.wsMessages.length > 0);
  assert.deepEqual(srv.wsMessages[0], { type: 'heartbeat', current_task: null });
  await w.kick();

  srv.addTask('a', 't1');
  srv.broadcast({ type: 'task_available' });
  await until(() => srv.tasks.get('a')!.status === 'review');
  await w.kick();

  srv.broadcast({ type: 'rotate_thread', thread_id: 't1' });
  await until(() => srv.calls('POST', /\/summary$/).length === 1);
  await w.kick();
  assert.equal(w.sessions.get('t1'), undefined);
  await w.stop();
});

test('shutdown kills only the running child and fails the task', async () => {
  srv.addThread('t1');
  srv.addTask('a', 't1', 'HANG_ME');
  const w = makeWorker();
  const run = w.kick();
  await until(() => calls().length === 1);
  await w.stop();
  await run;
  const fails = srv.calls('POST', /\/fail$/);
  assert.equal(fails.length, 1);
  assert.match(fails[0]!.body.error, /shut down/);
});

test('lead: 409 exits with the holder; otherwise launches claude with TEAM_EPOCH and releases', async () => {
  srv.lead = { holder: 'other-mac', epoch: 7 };
  srv.epoch = 7;
  const errs: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errs.push(a.join(' ')); };
  try {
    assert.equal(await runLead({ config: cfg, takeover: false }), 1);
    assert.match(errs.join('\n'), /held by other-mac/);
    assert.equal(calls().length, 0);

    // takeover: retried until the holder releases
    setTimeout(() => { srv.lead = null; }, 150);
    assert.equal(await runLead({ config: cfg, takeover: true, takeoverRetryMs: 50, takeoverWaitMs: 5_000 }), 0);
  } finally {
    console.error = orig;
  }
  const takes = srv.calls('POST', /^\/api\/lead\/take/);
  assert.deepEqual(takes[0]!.body, {});
  assert.deepEqual(takes[1]!.body, { takeover: true });
  const c = calls();
  assert.equal(c.length, 1);
  assert.deepEqual(c[0]!.argv, ['--agent', 'team:lead', '--model', 'fable']);
  assert.equal(c[0]!.env.TEAM_EPOCH, '8');
  assert.equal(c[0]!.env.CLAUDE_CODE_EFFORT_LEVEL, 'medium');
  assert.deepEqual(srv.calls('POST', /^\/api\/lead\/release/).map((r) => r.body), [{ epoch: 8 }]);
  assert.equal(srv.lead, null);
});
