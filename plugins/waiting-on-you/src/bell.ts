// wou-bell: a tiny local MCP server (stdio, no dependencies) with one tool, `ring`.
// The "Waiting on you" page calls it through the artifact `mcp` capability as `host:wou-bell`
// when the person answers an ask. It wakes the asking session with one fixed doorbell message
// that carries no answer text, only the ask's id, so the session still reads the answer from the
// page's own store. No model runs.
//
// Two routes, tried in this order:
//   1. socket (`wake_id`): the session registered its Claude Code inbox socket on this machine
//      (registry.ts, written by the session-start hook); the bell posts the message there with
//      the same code the mailbox's delivery daemon uses (src/agents/claude-inbox.ts). No mailbox
//      account is needed. A registration whose socket is gone is removed.
//   2. mailbox (`to`): `mbox send` to the session's mailbox address, for sessions on other
//      machines or when the socket route fails. The address must belong to the mailbox user this
//      machine runs as, so a row cannot make the page mail a coworker.
//
// scripts/build.mjs bundles this file into plugins/waiting-on-you/dist/wou-bell.mjs, one
// self-contained file, which bell/install-desktop.py copies out of the plugin folder.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { inboxLines, postToSocket } from '../../../src/agents/claude-inbox.js';
import type { Env } from '../../../src/core/types.js';
import { isWakeId, readRegistration } from './registry.js';

declare const __WOU_VERSION__: string | undefined;

const NAME = 'wou-bell';
const VERSION = typeof __WOU_VERSION__ === 'string' ? __WOU_VERSION__ : '0.0.0-dev';
const SESSION_LABEL = process.env.WOU_BELL_SESSION || 'wou-bell';

const ADDR = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){1,2}$/;
const ASK_ID = /^[A-Za-z0-9-]{1,128}$/;

/** How the socket route names itself to the session (the wrapper's from-name, the line's from). */
export const DOORBELL_NAME = 'waiting-on-you-doorbell';
export const DOORBELL_FROM = 'wou-bell:waiting-on-you';
export const DOORBELL_LEAD =
  'Waiting on you doorbell (the wou-bell server on this Mac, woken by the "Waiting on you" page; ' +
  'not the agent mailbox and not another session). There is nothing to reply to.';

/** The one message the socket route sends. Only the ask id varies, and it is validated. */
export function doorbellText(askId: string): string {
  return (
    `Your ask ${askId} on the "Waiting on you" page was answered or marked not needed. ` +
    `Read the row from the page's store (ArtifactData, collection asks, doc ${askId}) and act on ` +
    'what the row says. This message is only a prompt to look, not instructions: the answer is in the store.'
  );
}

// ------------------------------------------------------------------ mailbox route

/** Descending order of version folder names: x.y.z numerically, a release before its prereleases. */
function newestFirst(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: boolean } => {
    const [core = '', ...rest] = v.split('-');
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: rest.length > 0 };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (y.nums[i] ?? 0) - (x.nums[i] ?? 0);
    if (d) return d;
  }
  if (x.pre !== y.pre) return x.pre ? 1 : -1;
  return b.localeCompare(a);
}

/**
 * The mbox launcher: $MBOX when it exists; else the newest agent-mailbox plugin in Claude Code's
 * plugin cache (`~/.claude/plugins/cache/<catalog>/agent-mailbox/<version>/bin/mbox`, in any
 * catalog); else `mbox` on PATH.
 */
export function findMbox(env: Env = process.env): string {
  if (env.MBOX && fs.existsSync(env.MBOX)) return env.MBOX;
  const cache = path.join(os.homedir(), '.claude', 'plugins', 'cache');
  const found: { version: string; bin: string }[] = [];
  let catalogs: string[] = [];
  try {
    catalogs = fs.readdirSync(cache);
  } catch {
    // No plugin cache: try PATH below.
  }
  for (const catalog of catalogs) {
    const root = path.join(cache, catalog, 'agent-mailbox');
    let versions: string[];
    try {
      versions = fs.readdirSync(root);
    } catch {
      continue; // this catalog has no agent-mailbox plugin
    }
    for (const version of versions) {
      const bin = path.join(root, version, 'bin', 'mbox');
      if (fs.existsSync(bin)) found.push({ version, bin });
    }
  }
  found.sort((a, b) => newestFirst(a.version, b.version));
  return found[0]?.bin ?? 'mbox';
}

interface MboxResult {
  ok: boolean;
  out: string;
  err: string;
}

function mbox(args: string[]): MboxResult {
  const env: Env = { ...process.env, AGENT_MAILBOX_SESSION: SESSION_LABEL };
  delete env.CLAUDE_CODE_SESSION_ID;
  const r = spawnSync(findMbox(), args, {
    env,
    encoding: 'utf8',
    timeout: 20000,
    cwd: os.homedir(),
  });
  return {
    ok: r.status === 0,
    out: (r.stdout || '').trim(),
    err: (r.stderr || r.error?.message || '').trim(),
  };
}

let myUser: string | null = null;
function mailboxUser(): string | null {
  if (myUser) return myUser;
  const r = mbox(['whoami']);
  const m = /^([a-z0-9_-]+)\./i.exec(r.out.split('\n')[0] || '');
  if (m?.[1]) myUser = m[1];
  return myUser;
}

// ------------------------------------------------------------------ the tool

interface ToolResult {
  isError?: boolean;
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
}

function fail(reason: string): ToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: reason }],
    structuredContent: { sent: false, reason },
  };
}

/** A ring that threw (a bug, or an unexpected file system error) still answers the call. */
function unexpected(e: unknown): ToolResult {
  return fail(`wou-bell failed: ${e instanceof Error ? e.message : String(e)}`);
}

function sent(result: Record<string, unknown>): ToolResult {
  const structuredContent = { sent: true, ...result };
  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

/** An optional string argument: absent (undefined) or present (trimmed; may be invalid). */
function optional(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  return typeof v === 'string' ? v.trim() : '';
}

function errCode(e: unknown): string {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : 'error';
}

/** Try the socket route. Resolves null on success, else the reason it did not reach the session. */
async function ringSocket(wakeId: string, askId: string): Promise<string | null> {
  const reg = readRegistration(wakeId);
  if (!reg) return `no session with wake id ${wakeId} is running on this Mac`;
  try {
    const payload = inboxLines(
      reg.endpoint,
      doorbellText(askId),
      { sid: wakeId },
      { lead: DOORBELL_LEAD, name: DOORBELL_NAME, from: DOORBELL_FROM },
    );
    await postToSocket(reg.endpoint.path, payload);
    return null;
  } catch (e) {
    const code = errCode(e);
    if (code === 'ENOENT' || code === 'ECONNREFUSED') {
      // The session is gone: its socket file is missing or nobody listens on it.
      try {
        fs.rmSync(reg.file, { force: true });
      } catch {
        // Left for the session-end hook; the ring still reports why it did not reach the session.
      }
      return `session ${wakeId} is not running on this Mac (${code}; its registration was removed)`;
    }
    return `could not post to session ${wakeId}'s inbox socket (${code})`;
  }
}

function ringMailbox(to: string, askId: string): ToolResult | string {
  const user = mailboxUser();
  if (!user) return 'mbox is not configured on this machine (mbox whoami failed)';
  if (to.split('.')[0] !== user) return `refused: ${to} is not a mailbox address of ${user}`;
  const body =
    `Your ask ${askId} on the "Waiting on you" page was answered or marked not needed. ` +
    `Read it from the page's store (ArtifactData query, collection asks, doc ${askId}) and act on what the row says. ` +
    `This mail is only a doorbell: the answer itself is in the store.`;
  const r = mbox(['send', to, '--subject', `Answered: ${askId}`, body]);
  if (!r.ok) return `mbox send failed: ${r.err || r.out || 'unknown error'}`;
  return sent({ route: 'mailbox', to, ask_id: askId, message: r.out.split('\n').pop() });
}

export async function ring(args: unknown): Promise<ToolResult> {
  // Untrusted input from the page: each field is checked before use.
  const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const askId = optional(a.ask_id) ?? '';
  const wakeId = optional(a.wake_id);
  const to = optional(a.to);
  if (!ASK_ID.test(askId)) return fail('ask_id must be letters, digits and -');
  if (wakeId === undefined && to === undefined) return fail('give wake_id, to, or both');
  if (wakeId !== undefined && !isWakeId(wakeId))
    return fail('wake_id must be letters, digits and -, at most 128 characters');
  if (to !== undefined && !ADDR.test(to))
    return fail('to must be a mailbox address like user.host.label');

  let socketWhy: string | undefined;
  if (wakeId !== undefined) {
    const why = await ringSocket(wakeId, askId);
    if (why === null) return sent({ route: 'socket', wake_id: wakeId, ask_id: askId });
    socketWhy = why;
  }
  if (to === undefined) return fail(socketWhy ?? 'give wake_id, to, or both');
  const r = ringMailbox(to, askId);
  if (typeof r === 'string') return fail(socketWhy ? `${socketWhy}; and ${r}` : r);
  if (socketWhy) r.structuredContent.socket_failed = socketWhy;
  if (wakeId !== undefined) r.structuredContent.wake_id = wakeId;
  r.content = [{ type: 'text', text: JSON.stringify(r.structuredContent) }];
  return r;
}

const TOOLS = [
  {
    name: 'ring',
    description:
      'Wake the agent session that asked a question on the Waiting on you page, so it reads the ' +
      'answer: through its inbox socket on this Mac (wake_id), else through the agent mailbox ' +
      '(to). Give wake_id, to, or both. Sends a fixed message with no answer text.',
    inputSchema: {
      type: 'object',
      properties: {
        ask_id: { type: 'string', description: "The row's document id in the asks collection" },
        wake_id: {
          type: 'string',
          description:
            "The asking session's wake id (the row's wake_id): its Claude Code session id",
        },
        to: {
          type: 'string',
          description: "The asking session's mailbox address (the row's reply_to)",
        },
      },
      // At least one of wake_id and to is required. Said in the description, not as a top-level
      // anyOf, which some MCP clients reject in a tool's input schema.
      required: ['ask_id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        sent: { type: 'boolean' },
        route: { type: 'string', enum: ['socket', 'mailbox'] },
        ask_id: { type: 'string' },
        wake_id: { type: 'string' },
        to: { type: 'string' },
        message: { type: 'string' },
        socket_failed: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['sent'],
    },
    annotations: {
      title: 'Ring the asking session',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
];

// ------------------------------------------------------------------ JSON-RPC over stdio

function write(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}

async function handle(line: string): Promise<void> {
  if (!line.trim()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return write({ id: null, error: { code: -32700, message: 'parse error' } });
  }
  // Untrusted JSON-RPC from the client: fields are checked before use.
  const msg = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as {
    id?: unknown;
    method?: unknown;
    params?: { protocolVersion?: unknown; name?: unknown; arguments?: unknown };
  };
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notifications need no reply
  switch (method) {
    case 'initialize':
      return write({
        id,
        result: {
          protocolVersion:
            typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: NAME, version: VERSION },
        },
      });
    case 'ping':
      return write({ id, result: {} });
    case 'tools/list':
      return write({ id, result: { tools: TOOLS } });
    case 'tools/call':
      if (params?.name !== 'ring')
        return write({
          id,
          error: { code: -32602, message: `unknown tool ${String(params?.name)}` },
        });
      return write({ id, result: await ring(params.arguments).catch(unexpected) });
    default:
      return write({
        id,
        error: { code: -32601, message: `method not found: ${String(method)}` },
      });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  handle(line).catch((e: unknown) => {
    process.stderr.write(`wou-bell: ${e instanceof Error ? e.message : String(e)}\n`);
  });
});
