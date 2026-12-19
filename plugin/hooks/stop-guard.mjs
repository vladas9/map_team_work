#!/usr/bin/env node
// Stop hook: a worker session (TEAM_TASK_ID set) may not finish while its task
// is still `claimed` and nothing has been reported.
//
// Blocks at most once per stop: when Claude Code is already continuing because
// of a stop hook (`stop_hook_active`), the stop is allowed, and the runner
// files the final message as an automatic report. Any error allows the stop.

import { teamEnv, getJson, readStdinJson, runFailOpen } from './lib.mjs';

runFailOpen(async () => {
  const env = teamEnv();
  if (!env || !env.taskId) return;

  const input = await readStdinJson();
  if (input.stop_hook_active) return;

  const data = await getJson(env, `/api/tasks/${encodeURIComponent(env.taskId)}`);
  const task = data && data.task;
  if (!task || task.reported !== false || task.status !== 'claimed') return;

  const reason = [
    `Task ${env.taskId} is still claimed and has no report, so the lead cannot see your work.`,
    `Before you stop, call the team MCP tool report_result with task_id "${env.taskId}":`,
    'result (what you did, how you checked it, what is left), branch, files, and any open questions.',
    'If the work is not finished, report exactly how far you got; do not claim more than you verified.',
    'If you are blocked on a question only the lead can answer, call ask_lead instead and then stop.',
  ].join(' ');

  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
});
