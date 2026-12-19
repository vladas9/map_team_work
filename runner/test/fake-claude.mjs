#!/usr/bin/env node
// Fake `claude` for tests: logs each invocation, prints a JSON result like `--output-format json`.
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log(`${process.env.FAKE_CLAUDE_VERSION ?? '2.1.323'} (Claude Code)`);
  process.exit(0);
}
const dir = process.env.FAKE_CLAUDE_DIR;
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const prompt = opt('-p') ?? '';
const resume = opt('--resume');
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify({
  argv, prompt, resume, cwd: process.cwd(),
  env: {
    TEAM_TASK_ID: process.env.TEAM_TASK_ID ?? null,
    TEAM_EPOCH: process.env.TEAM_EPOCH ?? null,
    CLAUDE_CODE_EFFORT_LEVEL: process.env.CLAUDE_CODE_EFFORT_LEVEL ?? null,
    TEAM_MACHINE: process.env.TEAM_MACHINE ?? null,
  },
}) + '\n');

if (!argv.includes('-p')) process.exit(0); // interactive (lead) launch

if (prompt.includes('FAIL_ME')) { console.error('boom from fake claude'); process.exit(3); }
if (prompt.includes('HANG_ME')) { setTimeout(() => {}, 60_000); await new Promise(() => {}); }
if (prompt.includes('REPORT_ME')) {
  await fetch(`${process.env.TEAM_URL}/api/tasks/${process.env.TEAM_TASK_ID}/result`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.TEAM_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ result: 'reported by claude itself' }),
  });
}
let session = resume;
if (!session) {
  const counter = join(dir, 'counter');
  const n = (existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0) + 1;
  writeFileSync(counter, String(n));
  session = `s${n}`;
}
const result = prompt.includes('handoff summary') ? 'HANDOFF SUMMARY TEXT' : 'ok';
console.log(JSON.stringify({ type: 'result', is_error: false, session_id: session, result }));
