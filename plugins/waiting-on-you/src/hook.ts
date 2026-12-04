// The waiting-on-you plugin's session hooks, run through bin/wou-hook:
//
//   wou-hook session-start   print the reminder (hooks/session-start.md) and this session's wake
//                            id, and register its inbox socket for the doorbell (registry.ts)
//   wou-hook session-end     remove that registration
//
// A hook must never fail or slow the session: everything is caught, the exit code is always 0,
// and nothing here waits on the network. The messaging token is written only to the 0600
// registration file, never printed or logged.
import fs from 'node:fs';
import { endpointFromEnv } from '../../../src/agents/claude-inbox.js';
import type { Env } from '../../../src/core/types.js';
import { isWakeId, removeRegistration, writeRegistration } from './registry.js';

const NO_ROUTE =
  'Waiting on you doorbell: this session has no inbox socket the doorbell can reach directly, so ' +
  'leave `wake_id` out of your ask rows; `reply_to` (your agent-mailbox address) is the only way ' +
  'the page can wake you.';

function reminder(): string {
  try {
    const md = fs.readFileSync(new URL('../hooks/session-start.md', import.meta.url), 'utf8');
    return md.replace(/\n+$/, '');
  } catch {
    return (
      'Waiting on you (plugin): put asks only the person can answer on their pinned "Waiting on ' +
      'you" page with the `waiting-on-you` skill.'
    );
  }
}

function sessionStart(env: Env): string {
  const sid = env.CLAUDE_CODE_SESSION_ID;
  const endpoint = endpointFromEnv(env);
  let line = NO_ROUTE;
  if (isWakeId(sid) && endpoint) {
    try {
      writeRegistration(sid, endpoint, env);
      line =
        `Waiting on you doorbell: your wake id is ${sid}. Put it in each ask row you add as ` +
        '`wake_id`, so the page can wake this session when the person answers (on this Mac, ' +
        'without the agent mailbox).';
    } catch {
      line = NO_ROUTE;
    }
  }
  return `${reminder()}\n\n${line}\n`;
}

function sessionEnd(env: Env): void {
  const sid = env.CLAUDE_CODE_SESSION_ID;
  if (isWakeId(sid)) removeRegistration(sid, env);
}

function main(argv: readonly string[], env: Env): void {
  const event = argv[0];
  if (event === 'session-start') process.stdout.write(sessionStart(env));
  else if (event === 'session-end') sessionEnd(env);
}

try {
  main(process.argv.slice(2), process.env);
} catch {
  // A hook never fails the session.
}
process.exitCode = 0;
