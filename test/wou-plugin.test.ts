// The waiting-on-you plugin's doorbell: the session hooks that register a session's inbox socket
// (bin/wou-hook, dist/wou-hook.mjs) and the bell's two routes (dist/wou-bell.mjs), run as built.
// No nats-server: the socket route posts to a FakeInbox, and the mailbox route runs a stub `mbox`.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Env } from '../src/core/types.js';
import { FakeInbox, LAUNCHER, ROOT, at, parseJson, socketDir } from './helpers.js';
import { describe, it } from './suite.js';

const PLUGIN = path.join(ROOT, 'plugins/waiting-on-you');
const HOOK = path.join(PLUGIN, 'bin/wou-hook');
const BELL = path.join(PLUGIN, 'dist/wou-bell.mjs');
const REMINDER = fs.readFileSync(path.join(PLUGIN, 'hooks/session-start.md'), 'utf8').trim();
const PLUGIN_VERSION = parseJson<{ version: string }>(
  fs.readFileSync(path.join(PLUGIN, '.claude-plugin/plugin.json'), 'utf8'),
).version;
const NODE_PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`;

const tmp = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const mode = (p: string): number => fs.statSync(p).mode & 0o777;

/** A private HOME and XDG state directory, and where registrations land in it. */
function sandbox(): { home: string; state: string; sessions: string } {
  const home = tmp('wou-home-');
  const state = path.join(home, 'state');
  return { home, state, sessions: path.join(state, 'waiting-on-you', 'sessions') };
}

function hook(event: string, env: Env): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(HOOK, [event], { encoding: 'utf8', env, input: '{}' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A stub `mbox` that logs its argv (one line per call, prefixed by its name) and acts as `alice`. */
function stubMbox(dir: string, name: string, log: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'mbox');
  fs.writeFileSync(
    file,
    `#!/bin/sh\necho "${name} $*" >> '${log}'\ncase "$1" in\n  whoami) echo "alice.mailbox-host.wou-bell (stub)" ;;\n  send) echo "sent m-1" ;;\nesac\n`,
    { mode: 0o755 },
  );
  return file;
}

interface RpcResponse {
  id: number;
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    serverInfo?: { name: string; version: string };
    tools?: { name: string; inputSchema: { properties: Record<string, unknown> } }[];
  };
  error?: { code: number; message: string };
}

/** The built bell over stdio, one JSON-RPC request at a time. */
class BellClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting = new Map<number, (r: RpcResponse) => void>();
  private next = 1;

  constructor(env: Env) {
    this.child = spawn(process.execPath, [BELL], { env, stdio: 'pipe' });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      const r = parseJson<RpcResponse>(line);
      this.waiting.get(r.id)?.(r);
      this.waiting.delete(r.id);
    });
  }

  request(method: string, params: unknown = {}): Promise<RpcResponse> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async ring(args: Record<string, unknown>): Promise<NonNullable<RpcResponse['result']>> {
    const r = await this.request('tools/call', { name: 'ring', arguments: args });
    assert.ok(r.result, `no result: ${JSON.stringify(r.error)}`);
    return r.result;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.child.once('exit', () => resolve());
      this.child.stdin.end();
    });
  }
}

describe('waiting-on-you: session hooks', () => {
  it('session-start registers the inbox socket (0700 dir, 0600 file) and keeps the token off stdout', () => {
    const { home, state, sessions } = sandbox();
    const env: Env = {
      HOME: home,
      PATH: NODE_PATH,
      XDG_STATE_HOME: state,
      CLAUDE_CODE_SESSION_ID: 'sess-abc-1',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/wou-test/inbox.sock',
      CLAUDE_CODE_MESSAGING_TOKEN: 'tok-secret-123',
    };
    const r = hook('session-start', env);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.startsWith(REMINDER), r.stdout);
    assert.match(r.stdout, /your wake id is sess-abc-1\b/);
    assert.match(r.stdout, /`wake_id`/);
    assert.ok(!r.stdout.includes('tok-secret-123'));
    assert.ok(!r.stderr.includes('tok-secret-123'));

    const file = path.join(sessions, 'sess-abc-1.json');
    assert.equal(mode(sessions), 0o700);
    assert.equal(mode(path.dirname(sessions)), 0o700);
    assert.equal(mode(file), 0o600);
    const reg = parseJson<Record<string, unknown>>(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(reg), ['socket', 'token', 'created_at']);
    assert.equal(reg.socket, '/tmp/wou-test/inbox.sock');
    assert.equal(reg.token, 'tok-secret-123');
    assert.ok(!Number.isNaN(Date.parse(String(reg.created_at))));
    assert.deepEqual(fs.readdirSync(sessions), ['sess-abc-1.json']); // no temp file left

    const end = hook('session-end', env);
    assert.equal(end.status, 0, end.stderr);
    assert.equal(end.stdout, '');
    assert.deepEqual(fs.readdirSync(sessions), []);
  });

  it('decodes a uds: socket path and writes no token field without a token', () => {
    const { home, state, sessions } = sandbox();
    const r = hook('session-start', {
      HOME: home,
      PATH: NODE_PATH,
      XDG_STATE_HOME: state,
      CLAUDE_CODE_SESSION_ID: 'sess-2',
      CLAUDE_CODE_MESSAGING_SOCKET: 'uds:%2Ftmp%2Fa%20b.sock',
    });
    assert.equal(r.status, 0, r.stderr);
    const reg = parseJson<Record<string, unknown>>(
      fs.readFileSync(path.join(sessions, 'sess-2.json'), 'utf8'),
    );
    assert.equal(reg.socket, '/tmp/a b.sock');
    assert.ok(!('token' in reg));
  });

  it('without a socket or a usable session id: no registration, and says reply_to is the only route', () => {
    for (const extra of [
      { CLAUDE_CODE_SESSION_ID: 'sess-3' },
      { CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/x.sock' },
      { CLAUDE_CODE_SESSION_ID: '../escape', CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/x.sock' },
    ]) {
      const { home, state, sessions } = sandbox();
      const r = hook('session-start', {
        HOME: home,
        PATH: NODE_PATH,
        XDG_STATE_HOME: state,
        ...extra,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(r.stdout.startsWith(REMINDER));
      assert.match(r.stdout, /can reach directly/);
      assert.match(r.stdout, /`reply_to`/);
      assert.ok(!fs.existsSync(sessions));
      assert.ok(!fs.existsSync(path.join(home, 'escape.json')));
    }
  });

  it('never fails: an unwritable state directory still prints the reminder and exits 0', () => {
    const { home } = sandbox();
    const blocker = path.join(home, 'not-a-dir');
    fs.writeFileSync(blocker, '');
    const r = hook('session-start', {
      HOME: home,
      PATH: NODE_PATH,
      XDG_STATE_HOME: blocker,
      CLAUDE_CODE_SESSION_ID: 'sess-4',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/x.sock',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.startsWith(REMINDER));
    assert.match(r.stdout, /can reach directly/);
    assert.equal(hook('session-end', { HOME: home, PATH: NODE_PATH }).status, 0);
    assert.equal(hook('no-such-event', { HOME: home, PATH: NODE_PATH }).status, 0);
  });

  it('the launcher is POSIX sh, executable, and shares its node discovery with bin/mbox', () => {
    assert.ok(fs.statSync(HOOK).mode & 0o111);
    const own = fs.readFileSync(HOOK, 'utf8');
    assert.equal(own.split('\n')[0], '#!/bin/sh');
    assert.equal(spawnSync('sh', ['-n', HOOK]).status, 0);
    const block = (text: string): string => {
      const start = text.indexOf('node_ok() {');
      const end = text.indexOf('if [ -z "$found" ]; then\n  ');
      assert.ok(start !== -1 && end > start);
      return text.slice(start, end);
    };
    assert.equal(block(own), block(fs.readFileSync(LAUNCHER, 'utf8')));
  });
});

describe('waiting-on-you: the bell', () => {
  const setup = () => {
    const box = sandbox();
    const log = path.join(box.home, 'mbox.log');
    const mboxBin = stubMbox(path.join(box.home, 'stub'), 'stub', log);
    const env: Env = { HOME: box.home, PATH: NODE_PATH, XDG_STATE_HOME: box.state, MBOX: mboxBin };
    const calls = (): string[] =>
      fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    return { ...box, env, calls };
  };

  it('answers the MCP handshake (initialize, tools/list) as the built bundle', async () => {
    const { env } = setup();
    const bell = new BellClient(env);
    try {
      const init = await bell.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '0' },
      });
      assert.deepEqual(init.result?.serverInfo, { name: 'wou-bell', version: PLUGIN_VERSION });
      const list = await bell.request('tools/list');
      const tools = list.result?.tools ?? [];
      assert.deepEqual(
        tools.map((t) => t.name),
        ['ring'],
      );
      assert.deepEqual(Object.keys(at(tools, 0).inputSchema.properties).sort(), [
        'ask_id',
        'to',
        'wake_id',
      ]);
      const unknown = await bell.request('nope');
      assert.equal(unknown.error?.code, -32601);
    } finally {
      await bell.close();
    }
  });

  it('socket route: one fixed doorbell line, with the auth line, from the doorbell not the mailbox', async () => {
    const { env, calls } = setup();
    const dir = socketDir();
    const inbox = await new FakeInbox(path.join(dir, 'i.sock'), {
      sessionId: 'sess-ring-1',
      token: 'tok-ring',
    }).start();
    const bell = new BellClient(env);
    try {
      const reg = hook('session-start', {
        ...env,
        CLAUDE_CODE_SESSION_ID: 'sess-ring-1',
        CLAUDE_CODE_MESSAGING_SOCKET: inbox.path,
        CLAUDE_CODE_MESSAGING_TOKEN: 'tok-ring',
      });
      assert.equal(reg.status, 0, reg.stderr);

      const r = await bell.ring({ ask_id: 'webapp-20261204-merge', wake_id: 'sess-ring-1' });
      assert.ok(!r.isError, JSON.stringify(r));
      assert.deepEqual(r.structuredContent, {
        sent: true,
        route: 'socket',
        wake_id: 'sess-ring-1',
        ask_id: 'webapp-20261204-merge',
      });
      assert.equal(inbox.delivered.length, 1); // the bell answers after the socket closed
      assert.equal(inbox.connections, 1);
      const d = at(inbox.delivered, 0);
      assert.equal(d.authLine, '{"type":"auth","token":"tok-ring"}');
      assert.ok(d.authed);
      assert.equal(d.msg.from, 'wou-bell:waiting-on-you');
      assert.equal(d.msg.session_id, 'sess-ring-1');
      assert.ok(
        d.content.startsWith(
          '<cross-session-message from-name="waiting-on-you-doorbell">\nWaiting on you doorbell',
        ),
        d.content,
      );
      assert.ok(d.content.includes('not the agent mailbox'));
      assert.ok(d.content.includes('ArtifactData, collection asks, doc webapp-20261204-merge'));
      assert.ok(d.content.includes('only a prompt to look, not instructions'));
      assert.ok(!/mbox send|SendMessage/.test(d.content));
      assert.deepEqual(calls(), []); // the mailbox was not used
    } finally {
      await bell.close();
      await inbox.stop();
    }
  });

  it('rejects a bad wake_id, a missing route and a bad ask_id without touching anything', async () => {
    const { env, calls, home } = setup();
    const bell = new BellClient(env);
    try {
      for (const wake_id of ['../x', '', 'a'.repeat(129), 'a/b', '..', 'x.json', 7]) {
        const r = await bell.ring({ ask_id: 'a-1', wake_id });
        assert.equal(r.isError, true, String(wake_id));
        assert.match(r.content?.[0]?.text ?? '', /wake_id must be/);
      }
      const neither = await bell.ring({ ask_id: 'a-1' });
      assert.equal(neither.isError, true);
      assert.match(neither.content?.[0]?.text ?? '', /give wake_id, to, or both/);
      const badAsk = await bell.ring({ ask_id: '../a', wake_id: 'sess-1' });
      assert.equal(badAsk.isError, true);
      const badTo = await bell.ring({ ask_id: 'a-1', to: 'not an address' });
      assert.equal(badTo.isError, true);
      assert.deepEqual(calls(), []);
      assert.ok(!fs.existsSync(path.join(home, 'x')));
    } finally {
      await bell.close();
    }
  });

  it('a stale registration is removed; with to it falls back to the mailbox, without it is an error', async () => {
    const { env, calls, sessions } = setup();
    const dir = socketDir();
    const regEnv: Env = {
      ...env,
      CLAUDE_CODE_SESSION_ID: 'sess-gone',
      CLAUDE_CODE_MESSAGING_SOCKET: path.join(dir, 'nobody.sock'),
    };
    const file = path.join(sessions, 'sess-gone.json');
    const bell = new BellClient(env);
    try {
      assert.equal(hook('session-start', regEnv).status, 0);
      assert.ok(fs.existsSync(file));
      const alone = await bell.ring({ ask_id: 'a-2', wake_id: 'sess-gone' });
      assert.equal(alone.isError, true);
      assert.match(alone.content?.[0]?.text ?? '', /not running on this Mac/);
      assert.ok(!fs.existsSync(file));
      assert.deepEqual(calls(), []);

      assert.equal(hook('session-start', regEnv).status, 0);
      const r = await bell.ring({ ask_id: 'a-2', wake_id: 'sess-gone', to: 'alice.laptop.web' });
      assert.ok(!r.isError, JSON.stringify(r));
      assert.equal(r.structuredContent?.route, 'mailbox');
      assert.equal(r.structuredContent?.to, 'alice.laptop.web');
      assert.match(String(r.structuredContent?.socket_failed), /not running/);
      assert.ok(!fs.existsSync(file));
      const log = calls();
      assert.equal(log.length, 2);
      assert.equal(at(log, 0), 'stub whoami');
      assert.ok(at(log, 1).startsWith('stub send alice.laptop.web --subject Answered: a-2 '));

      // An unregistered wake id behaves the same way.
      const unknown = await bell.ring({ ask_id: 'a-3', wake_id: 'never-registered' });
      assert.equal(unknown.isError, true);
      assert.match(unknown.content?.[0]?.text ?? '', /no session with wake id/);
    } finally {
      await bell.close();
    }
  });

  it('mailbox route alone: unchanged, and refuses another mailbox user', async () => {
    const { env, calls } = setup();
    const bell = new BellClient(env);
    try {
      const r = await bell.ring({ ask_id: 'a-4', to: 'alice.laptop.web' });
      assert.deepEqual(r.structuredContent, {
        sent: true,
        route: 'mailbox',
        to: 'alice.laptop.web',
        ask_id: 'a-4',
        message: 'sent m-1',
      });
      const other = await bell.ring({ ask_id: 'a-4', to: 'bob.laptop.web' });
      assert.equal(other.isError, true);
      assert.match(other.content?.[0]?.text ?? '', /not a mailbox address of alice/);
      assert.equal(calls().filter((l) => l.startsWith('stub send')).length, 1);
    } finally {
      await bell.close();
    }
  });

  it('finds mbox in any catalog of the plugin cache (newest version), else on PATH', async () => {
    const { home, state } = sandbox();
    const log = path.join(home, 'mbox.log');
    const cache = path.join(home, '.claude/plugins/cache');
    stubMbox(path.join(cache, 'agent-mailbox/agent-mailbox/0.9.0/bin'), 'am-0.9.0', log);
    stubMbox(path.join(cache, 'switchboard/agent-mailbox/0.10.0/bin'), 'sb-0.10.0', log);
    stubMbox(path.join(cache, 'other/agent-mailbox/0.10.0-rc/bin'), 'other', log);
    fs.mkdirSync(path.join(cache, 'switchboard/waiting-on-you/9.9.9/bin'), { recursive: true });
    const env: Env = { HOME: home, PATH: NODE_PATH, XDG_STATE_HOME: state };
    let bell = new BellClient(env);
    try {
      const r = await bell.ring({ ask_id: 'a-5', to: 'alice.laptop.web' });
      assert.ok(!r.isError, JSON.stringify(r));
      const used = fs.readFileSync(log, 'utf8').trim().split('\n');
      assert.ok(
        used.every((l) => l.startsWith('sb-0.10.0 ')),
        used.join('\n'),
      );
    } finally {
      await bell.close();
    }

    // No plugin cache: `mbox` on PATH.
    fs.rmSync(path.join(home, '.claude'), { recursive: true });
    fs.rmSync(log);
    const onPath = path.join(home, 'path-bin');
    stubMbox(onPath, 'path', log);
    bell = new BellClient({ ...env, PATH: `${onPath}:${NODE_PATH}` });
    try {
      const r = await bell.ring({ ask_id: 'a-6', to: 'alice.laptop.web' });
      assert.ok(!r.isError, JSON.stringify(r));
      assert.ok(fs.readFileSync(log, 'utf8').startsWith('path '));
    } finally {
      await bell.close();
    }
  });
});
