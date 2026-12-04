#!/usr/bin/env node
// wou-bell: a tiny local MCP server (stdio, no dependencies) with one tool, `ring`.
// The "Waiting on you" page calls it through the artifact `mcp` capability as `host:wou-bell`
// when the person answers an ask. It sends one fixed doorbell mail to the asking session's
// mailbox address, which wakes that session. No model runs; the mail carries no answer text,
// only the ask's id, so the session still reads the answer from the page's own store.
//
// Guards: the address must be a mailbox address of the same mailbox user this machine runs as
// (so a row cannot make the page mail a coworker), and the id must be a plain row id.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const NAME = 'wou-bell';
const VERSION = '1.0.0';
const SESSION_LABEL = process.env.WOU_BELL_SESSION || 'wou-bell';

function findMbox() {
  if (process.env.MBOX && existsSync(process.env.MBOX)) return process.env.MBOX;
  const root = join(homedir(), '.claude', 'plugins', 'cache', 'agent-mailbox', 'agent-mailbox');
  try {
    const versions = readdirSync(root)
      .filter((v) => existsSync(join(root, v, 'bin', 'mbox')))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (versions.length) return join(root, versions[0], 'bin', 'mbox');
  } catch {
    // No plugin cache (agent-mailbox installed some other way): try PATH below.
  }
  return 'mbox'; // fall back to PATH
}

function mbox(args) {
  const env = { ...process.env, AGENT_MAILBOX_SESSION: SESSION_LABEL };
  delete env.CLAUDE_CODE_SESSION_ID;
  const r = spawnSync(findMbox(), args, { env, encoding: 'utf8', timeout: 20000, cwd: homedir() });
  return {
    ok: r.status === 0,
    out: (r.stdout || '').trim(),
    err: (r.stderr || r.error?.message || '').trim(),
  };
}

let myUser = null;
function mailboxUser() {
  if (myUser) return myUser;
  const r = mbox(['whoami']);
  const m = /^([a-z0-9_-]+)\./i.exec(r.out.split('\n')[0] || '');
  if (m) myUser = m[1];
  return myUser;
}

const ADDR = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){1,2}$/;
const ASK_ID = /^[A-Za-z0-9-]{1,128}$/;

function ring({ to, ask_id } = {}) {
  to = typeof to === 'string' ? to.trim() : '';
  ask_id = typeof ask_id === 'string' ? ask_id.trim() : '';
  if (!ADDR.test(to)) return fail('to must be a mailbox address like user.host.label');
  if (!ASK_ID.test(ask_id)) return fail('ask_id must be letters, digits and -');
  const user = mailboxUser();
  if (!user) return fail('mbox is not configured on this machine (mbox whoami failed)');
  if (to.split('.')[0] !== user) return fail(`refused: ${to} is not a mailbox address of ${user}`);
  const body =
    `Your ask ${ask_id} on the "Waiting on you" page was answered or marked not needed. ` +
    `Read it from the page's store (ArtifactData query, collection asks, doc ${ask_id}) and act on what the row says. ` +
    `This mail is only a doorbell: the answer itself is in the store.`;
  const r = mbox(['send', to, '--subject', `Answered: ${ask_id}`, body]);
  if (!r.ok) return fail(`mbox send failed: ${r.err || r.out || 'unknown error'}`);
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ sent: true, to, ask_id, message: r.out.split('\n').pop() }),
      },
    ],
    structuredContent: { sent: true, to, ask_id },
  };
}

function fail(msg) {
  return {
    isError: true,
    content: [{ type: 'text', text: msg }],
    structuredContent: { sent: false, reason: msg },
  };
}

const TOOLS = [
  {
    name: 'ring',
    description:
      'Send a fixed doorbell mail to the agent session that asked a question on the Waiting on you page, ' +
      'so it wakes and reads the answer. Sends no answer text.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: "The asking session's mailbox address (the row's reply_to)",
        },
        ask_id: { type: 'string', description: "The row's document id in the asks collection" },
      },
      required: ['to', 'ask_id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        sent: { type: 'boolean' },
        to: { type: 'string' },
        ask_id: { type: 'string' },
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

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return replyError(null, -32700, 'parse error');
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notifications need no reply
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: NAME, version: VERSION },
      });
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call':
      if (params?.name !== 'ring') return replyError(id, -32602, `unknown tool ${params?.name}`);
      return reply(id, ring(params.arguments));
    default:
      return replyError(id, -32601, `method not found: ${method}`);
  }
});
