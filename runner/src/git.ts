import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type GitOptions = { repo: string; worktreeRoot: string; remote: string; baseBranch?: string };
export type Worktree = { path: string; branch: string; warnings: string[] };

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args.join(' ')}: ${(stderr || err.message).trim()}`));
        else resolve(stdout.trim());
      });
  });
}
const ok = (cwd: string, args: string[]) => git(cwd, args).then(() => true, () => false);

export const safeName = (threadId: string): string =>
  threadId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'thread';

export const branchFor = (threadId: string): string => `team/${safeName(threadId)}`;

/**
 * One worktree per thread on branch `team/<thread>`, refreshed from the remote before each start.
 * Network/pull problems are returned as warnings rather than thrown: a stale tree is still workable.
 */
export async function ensureWorktree(opts: GitOptions, threadId: string): Promise<Worktree> {
  const { repo, remote } = opts;
  const branch = branchFor(threadId);
  const path = join(opts.worktreeRoot, safeName(threadId));
  const warnings: string[] = [];

  await git(repo, ['rev-parse', '--git-dir']); // throws if not a repo
  const hasRemote = (await git(repo, ['remote'])).split('\n').includes(remote);
  if (hasRemote) {
    try { await git(repo, ['fetch', '--prune', remote]); }
    catch (e) { warnings.push((e as Error).message); }
  }
  const remoteBranch = `refs/remotes/${remote}/${branch}`;
  const hasRemoteBranch = hasRemote && (await ok(repo, ['show-ref', '--verify', '--quiet', remoteBranch]));

  if (!existsSync(join(path, '.git'))) {
    mkdirSync(opts.worktreeRoot, { recursive: true });
    await git(repo, ['worktree', 'prune']);
    if (await ok(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])) {
      await git(repo, ['worktree', 'add', path, branch]);
    } else {
      const start = hasRemoteBranch ? `${remote}/${branch}` : await baseRef(opts, hasRemote);
      await git(repo, ['worktree', 'add', '--no-track', '-b', branch, path, start]);
    }
  }

  if (hasRemoteBranch) {
    // "git pull" for the thread branch (fetch already done above).
    try { await git(path, ['merge', '--ff-only', `${remote}/${branch}`]); }
    catch (e) { warnings.push((e as Error).message); }
  }
  return { path, branch, warnings };
}

async function baseRef(opts: GitOptions, hasRemote: boolean): Promise<string> {
  const { repo, remote, baseBranch } = opts;
  if (baseBranch) {
    if (hasRemote && (await ok(repo, ['show-ref', '--verify', '--quiet', `refs/remotes/${remote}/${baseBranch}`]))) {
      return `${remote}/${baseBranch}`;
    }
    return baseBranch;
  }
  if (hasRemote) {
    try {
      return await git(repo, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]);
    } catch { /* remote HEAD unknown */ }
  }
  return 'HEAD';
}
