// Shared helpers for the team hooks. No dependencies; Node 20+.
// Every helper fails soft: hooks must never break a Claude Code session.

export const FETCH_TIMEOUT_MS = 4000;

/** Team connection settings, or null when this machine is not configured. */
export function teamEnv() {
  const url = (process.env.TEAM_URL || '').trim().replace(/\/+$/, '');
  const token = (process.env.TEAM_TOKEN || '').trim();
  if (!url || !token) return null;
  return {
    url,
    token,
    machine: (process.env.TEAM_MACHINE || '').trim(),
    taskId: (process.env.TEAM_TASK_ID || '').trim(),
    epoch: (process.env.TEAM_EPOCH || '').trim(),
  };
}

/** GET a JSON document from the coordinator. Returns null on any failure. */
export async function getJson(env, path, timeoutMs = FETCH_TIMEOUT_MS) {
  try {
    const res = await fetch(env.url + path, {
      headers: { Authorization: `Bearer ${env.token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** Read the hook input from stdin. Returns {} when it is empty or not JSON. */
export async function readStdinJson() {
  if (process.stdin.isTTY) return {};
  try {
    let data = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) data += chunk;
    return data.trim() ? JSON.parse(data) : {};
  } catch {
    return {};
  }
}

/** Shorten text to at most `max` characters. */
export function clip(value, max) {
  const text = value == null ? '' : String(value).trim();
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 14)).trimEnd() + ' …[truncated]';
}

/** Run a hook body; any error or overrun ends the process quietly with exit 0. */
export function runFailOpen(main, hardLimitMs = 8000) {
  const timer = setTimeout(() => process.exit(0), hardLimitMs);
  timer.unref();
  Promise.resolve()
    .then(main)
    .catch(() => {})
    .finally(() => {
      process.exitCode = 0;
    });
}
