#!/usr/bin/env node
import { loadConfig } from './config.js';
import { runLead } from './lead.js';
import { Worker } from './worker.js';

const USAGE = `Usage:
  team work [--config <file>]               run the worker loop on this machine
  team lead [--takeover] [--config <file>] [-- <extra claude args>]
                                            become the lead and open an interactive session

Environment: TEAM_URL, TEAM_TOKEN, TEAM_MACHINE (required), TEAM_CONFIG (config file path,
default ~/.claude-team/config.json; see config.example.json).`;

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const cmd = argv.shift();
  const dd = argv.indexOf('--');
  const extra = dd >= 0 ? argv.splice(dd).slice(1) : [];
  let configPath: string | undefined;
  let takeover = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--config') configPath = argv[++i];
    else if (a.startsWith('--config=')) configPath = a.slice('--config='.length);
    else if (a === '--takeover') takeover = true;
    else if (a === '-h' || a === '--help') { console.log(USAGE); return 0; }
    else { console.error(`unknown argument: ${a}\n\n${USAGE}`); return 2; }
  }

  if (cmd === 'work') {
    const worker = new Worker({ config: loadConfig(configPath) });
    worker.start();
    return await new Promise<number>((resolve) => {
      let n = 0;
      const stop = (sig: string) => {
        if (n++) return;
        console.log(`\n${sig}: shutting down...`);
        void worker.stop().then(() => resolve(0));
      };
      process.on('SIGINT', () => stop('SIGINT'));
      process.on('SIGTERM', () => stop('SIGTERM'));
    });
  }
  if (cmd === 'lead') {
    return await runLead({ config: loadConfig(configPath, false), takeover, extraArgs: extra });
  }
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') { console.log(USAGE); return cmd ? 0 : 2; }
  console.error(`unknown command: ${cmd}\n\n${USAGE}`);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (e) => { console.error(`team: ${(e as Error).message}`); process.exit(1); },
);
