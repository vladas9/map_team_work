import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type RunnerConfig = {
  url: string;
  token: string;
  machine: string;
  /** Repository the workers operate on. */
  repo: string;
  /** Directory holding one worktree per thread. */
  worktreeRoot: string;
  taskTimeoutMs: number;
  claudeBin: string;
  sessionsFile: string;
  /** Branch new thread branches start from. Default: the remote's default branch, else HEAD. */
  baseBranch?: string;
  remote: string;
  /** Extra args appended to every worker `claude -p` launch (e.g. --permission-mode acceptEdits). */
  claudeExtraArgs: string[];
};

const expand = (p: string): string =>
  resolve(p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);

export function defaultConfigPath(): string {
  return process.env.TEAM_CONFIG ?? join(homedir(), '.claude-team', 'config.json');
}

/** Env (TEAM_URL, TEAM_TOKEN, TEAM_MACHINE) + config file. `needRepo` is false for `team lead`. */
export function loadConfig(path?: string, needRepo = true): RunnerConfig {
  const file = path ?? defaultConfigPath();
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } else if (path) {
    throw new Error(`config file not found: ${file}`);
  }
  const str = (k: string): string | undefined =>
    typeof raw[k] === 'string' && raw[k] !== '' ? (raw[k] as string) : undefined;

  const url = (process.env.TEAM_URL ?? str('url') ?? '').replace(/\/+$/, '');
  const token = process.env.TEAM_TOKEN ?? '';
  const machine = process.env.TEAM_MACHINE ?? str('machine') ?? '';
  const missing = [!url && 'TEAM_URL', !token && 'TEAM_TOKEN', !machine && 'TEAM_MACHINE'].filter(Boolean);
  if (missing.length) throw new Error(`missing environment: ${missing.join(', ')}`);

  const repo = str('repo');
  if (needRepo && !repo) throw new Error(`"repo" is not set in ${file} (see config.example.json)`);
  const base = join(homedir(), '.claude-team');
  const minutes = typeof raw.taskTimeoutMinutes === 'number' ? raw.taskTimeoutMinutes : 60;
  return {
    url,
    token,
    machine,
    repo: repo ? expand(repo) : '',
    worktreeRoot: expand(str('worktreeRoot') ?? join(base, 'worktrees')),
    taskTimeoutMs: typeof raw.taskTimeoutMs === 'number' ? raw.taskTimeoutMs : minutes * 60_000,
    claudeBin: str('claudeBin') ?? 'claude',
    sessionsFile: expand(str('sessionsFile') ?? join(base, 'sessions.json')),
    baseBranch: str('baseBranch'),
    remote: str('remote') ?? 'origin',
    claudeExtraArgs: Array.isArray(raw.claudeExtraArgs) ? raw.claudeExtraArgs.map(String) : [],
  };
}
