import { spawn, execFile, type ChildProcess } from 'node:child_process';

export type ClaudeRun = {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** Parsed from the `--output-format json` result object, when present. */
  sessionId?: string;
  resultText?: string;
  isError: boolean;
};

export type ClaudeRunOptions = {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  onSpawn?: (child: ChildProcess) => void;
};

/** `--output-format json` prints one result object; tolerate an event array or trailing-line JSON too. */
export function parseClaudeJson(stdout: string): { sessionId?: string; resultText?: string; isError: boolean } {
  const pick = (v: unknown) => {
    const obj = Array.isArray(v)
      ? [...v].reverse().find((e) => e && typeof e === 'object' && (e as { type?: string }).type === 'result') ??
        [...v].reverse().find((e) => e && typeof e === 'object' && 'session_id' in e)
      : v;
    if (!obj || typeof obj !== 'object') return undefined;
    const o = obj as Record<string, unknown>;
    return {
      sessionId: typeof o.session_id === 'string' ? o.session_id : undefined,
      resultText: typeof o.result === 'string' ? o.result : undefined,
      isError: o.is_error === true,
    };
  };
  const text = stdout.trim();
  const candidates = [text, ...text.split('\n').reverse()];
  for (const c of candidates) {
    if (!c.startsWith('{') && !c.startsWith('[')) continue;
    try {
      const r = pick(JSON.parse(c));
      if (r) return r;
    } catch { /* try next */ }
  }
  return { isError: false };
}

/** Runs claude with an args array (no shell), with a hard timeout (SIGTERM, then SIGKILL). */
export function runClaude(o: ClaudeRunOptions): Promise<ClaudeRun> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    const child = spawn(o.bin, o.args, { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'] });
    o.onSpawn?.(child);
    child.stdout!.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
    child.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-20_000); });

    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    }, o.timeoutMs);

    const finish = (code: number | null, signal: NodeJS.Signals | null, extraErr = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({ code, signal, timedOut, stdout, stderr: stderr + extraErr, ...parseClaudeJson(stdout) });
    };
    child.on('error', (e) => finish(127, null, `spawn ${o.bin}: ${e.message}`));
    child.on('close', (code, signal) => finish(code, signal));
  });
}

export function claudeVersion(bin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, ['--version'], { timeout: 20_000 }, (err, stdout) => {
      if (err) return reject(new Error(`cannot run ${bin} --version: ${err.message}`));
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(stdout);
      if (!m) return reject(new Error(`cannot parse claude version from: ${stdout.trim()}`));
      resolve(m[0]);
    });
  });
}

export function versionAtLeast(version: string, min: string): boolean {
  const a = version.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}
