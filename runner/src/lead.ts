import { spawn } from 'node:child_process';
import { Api, ApiError } from './api.js';
import type { RunnerConfig } from './config.js';
import { claudeVersion, versionAtLeast } from './claude.js';

export const MIN_CLAUDE_VERSION = '2.1.321';

export type LeadOptions = {
  config: RunnerConfig;
  takeover: boolean;
  extraArgs?: string[];
  api?: Api;
  heartbeatMs?: number;
  takeoverWaitMs?: number;
  takeoverRetryMs?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Returns the process exit code. */
export async function runLead(o: LeadOptions): Promise<number> {
  const cfg = o.config;
  const api = o.api ?? new Api(cfg.url, cfg.token);

  const version = await claudeVersion(cfg.claudeBin);
  if (!versionAtLeast(version, MIN_CLAUDE_VERSION)) {
    console.error(`Claude Code ${version} is too old: the lead needs >= ${MIN_CLAUDE_VERSION}. Run \`claude update\`.`);
    return 1;
  }

  // Take the lease.
  let epoch: number;
  const deadline = Date.now() + (o.takeoverWaitMs ?? 180_000);
  let announced = false;
  for (;;) {
    try {
      epoch = (await api.leadTake(o.takeover)).epoch;
      break;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409) throw e;
      const holder = String(e.body.holder ?? 'another machine');
      const until = typeof e.body.expires_at === 'number' ? new Date(e.body.expires_at).toLocaleTimeString() : 'unknown';
      if (!o.takeover) {
        console.error(`Lead role is held by ${holder} (lease until ${until}). Use \`team lead --takeover\` to ask for it.`);
        return 1;
      }
      if (Date.now() >= deadline) {
        console.error(`${holder} did not release the lead role in time (lease until ${until}). Try again later.`);
        return 1;
      }
      if (!announced) {
        console.error(`Lead role is held by ${holder}; asked it to release, waiting up to 3 minutes...`);
        announced = true;
      }
      await sleep(o.takeoverRetryMs ?? 5_000);
    }
  }

  const mc = await api.config('lead').catch(async (e) => {
    await api.leadRelease(epoch).catch(() => {});
    throw e;
  });
  console.error(`You are the lead (epoch ${epoch}). Model ${mc.model}, effort ${mc.effort}.`);

  const child = spawn(cfg.claudeBin, ['--agent', 'team:lead', '--model', mc.model, ...(o.extraArgs ?? [])], {
    stdio: 'inherit',
    env: {
      ...process.env,
      TEAM_URL: cfg.url,
      TEAM_TOKEN: cfg.token,
      TEAM_MACHINE: cfg.machine,
      TEAM_EPOCH: String(epoch),
      CLAUDE_CODE_EFFORT_LEVEL: mc.effort,
    },
  });

  let stale = false;
  const beat = setInterval(async () => {
    try {
      await api.leadHeartbeat(epoch);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        stale = true;
        clearInterval(beat);
        console.error(
          `\n\x07\x1b[1;41m !!! LEAD LEASE LOST (stale epoch ${epoch}) !!! \x1b[0m\n` +
          'Another machine is the lead now. The server rejects every lead action from this session.\n' +
          'Exit this session; run `team lead --takeover` if you need the role back.\n');
      } else {
        console.error(`\n[team] lead heartbeat failed: ${(e as Error).message} (lease expires 120 s after the last success)`);
      }
    }
  }, o.heartbeatMs ?? 30_000);

  // Ctrl-C belongs to the interactive child (same foreground process group); forward the rest.
  const ignore = () => {};
  const forward = (sig: NodeJS.Signals) => () => { child.kill(sig); };
  const fTerm = forward('SIGTERM');
  const fHup = forward('SIGHUP');
  process.on('SIGINT', ignore).on('SIGTERM', fTerm).on('SIGHUP', fHup);

  const code = await new Promise<number>((resolve) => {
    child.on('error', (e) => { console.error(`cannot start ${cfg.claudeBin}: ${e.message}`); resolve(127); });
    child.on('exit', (c, sig) => resolve(c ?? (sig ? 1 : 0)));
  });
  clearInterval(beat);
  process.off('SIGINT', ignore).off('SIGTERM', fTerm).off('SIGHUP', fHup);

  if (!stale) {
    try {
      await api.leadRelease(epoch);
      console.error('Lead role released.');
    } catch (e) {
      console.error(`Could not release the lead role: ${(e as Error).message} (the lease expires by itself in 2 minutes)`);
    }
  }
  return code;
}
