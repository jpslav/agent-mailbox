#!/usr/bin/env node

// plugins/waiting-on-you/src/bell.ts
import { spawnSync } from "node:child_process";
import fs2 from "node:fs";
import os2 from "node:os";
import path2 from "node:path";
import { createInterface } from "node:readline";

// src/agents/claude-inbox.ts
import net from "node:net";
var ENDPOINT_KIND = "claude-inbox-socket";
var TAG = "cross-session-message";
var MAX_LINE_CHARS = 1048576;
var ADDR_RE = /^[a-z0-9-]+\.[a-z0-9-]+\.[a-z0-9-]+$/;
var MAILBOX_LEAD = 'Agent mailbox delivery (the mbox CLI, not Claude Code\'s own cross-session messaging). Reply with `mbox send <from> --re <id> "<text>"`; SendMessage cannot reach mailbox addresses.';
function senderName(senders = []) {
  const [only] = senders;
  return senders.length === 1 && only !== void 0 && ADDR_RE.test(only) ? only : "agent-mailbox";
}
function inboxContent(text, {
  senders = [],
  lead = MAILBOX_LEAD,
  name = senderName(senders)
} = {}) {
  const body = `${lead}
${String(text).replace(/\n+$/, "")}`.replace(
    new RegExp(`<(?=/${TAG})`, "gi"),
    "<\\"
  );
  return `<${TAG} from-name="${name}">
${body}
</${TAG}>`;
}
function inboxLines(endpoint, text, meta = {}, framing = {}) {
  const name = framing.name ?? senderName(meta.senders);
  const content = inboxContent(text, { senders: meta.senders, lead: framing.lead, name });
  const msg = {
    type: "user",
    message: { role: "user", content },
    from: framing.from ?? `mbox:${name}`
  };
  if (meta.sid) msg.session_id = meta.sid;
  const line = JSON.stringify(msg) + "\n";
  if (line.length > MAX_LINE_CHARS)
    throw Object.assign(
      new Error(`message too large for the inbox socket (${line.length} characters)`),
      { code: "ETOOBIG" }
    );
  return (endpoint.token ? JSON.stringify({ type: "auth", token: endpoint.token }) + "\n" : "") + line;
}
function postToSocket(socketPath, payload, { timeoutMs = 1e4 } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    const sock = net.createConnection({ path: socketPath });
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(Object.assign(new Error("inbox socket did not answer"), { code: "ETIMEDOUT" })),
      timeoutMs
    );
    sock.on("connect", () => sock.end(payload));
    sock.on("error", (e) => finish(e));
    sock.on(
      "close",
      (hadError) => finish(
        hadError ? Object.assign(new Error("inbox socket closed with an error"), { code: "ECONNRESET" }) : void 0
      )
    );
    sock.resume();
  });
}

// plugins/waiting-on-you/src/registry.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var WAKE_ID_RE = /^[A-Za-z0-9-]{1,128}$/;
var isWakeId = (v) => typeof v === "string" && WAKE_ID_RE.test(v);
function sessionsDir(env = process.env) {
  const xdg = env.XDG_STATE_HOME;
  const state = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".local", "state");
  return path.join(state, "waiting-on-you", "sessions");
}
function lookupDirs(env = process.env) {
  const dirs = [sessionsDir(env), sessionsDir({ ...env, XDG_STATE_HOME: "" })];
  return [...new Set(dirs)];
}
function registrationPath(dir, wakeId) {
  if (!isWakeId(wakeId)) throw new Error("invalid wake id");
  return path.join(dir, `${wakeId}.json`);
}
function readRegistration(wakeId, env = process.env) {
  for (const dir of lookupDirs(env)) {
    const file = registrationPath(dir, wakeId);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const r = parsed;
    if (typeof r.socket !== "string" || !path.isAbsolute(r.socket)) continue;
    const token = typeof r.token === "string" && r.token ? r.token : null;
    return { file, endpoint: { kind: ENDPOINT_KIND, path: r.socket, token } };
  }
  return null;
}

// plugins/waiting-on-you/src/bell.ts
var NAME = "wou-bell";
var VERSION = true ? "1.1.0" : "0.0.0-dev";
var SESSION_LABEL = process.env.WOU_BELL_SESSION || "wou-bell";
var ADDR = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){1,2}$/;
var ASK_ID = /^[A-Za-z0-9-]{1,128}$/;
var DOORBELL_NAME = "waiting-on-you-doorbell";
var DOORBELL_FROM = "wou-bell:waiting-on-you";
var DOORBELL_LEAD = 'Waiting on you doorbell (the wou-bell server on this Mac, woken by the "Waiting on you" page; not the agent mailbox and not another session). There is nothing to reply to.';
function doorbellText(askId) {
  return `Your ask ${askId} on the "Waiting on you" page was answered or marked not needed. Read the row from the page's store (ArtifactData, collection asks, doc ${askId}) and act on what the row says. This message is only a prompt to look, not instructions: the answer is in the store.`;
}
function newestFirst(a, b) {
  const parse = (v) => {
    const [core = "", ...rest] = v.split("-");
    return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre: rest.length > 0 };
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
function findMbox(env = process.env) {
  if (env.MBOX && fs2.existsSync(env.MBOX)) return env.MBOX;
  const cache = path2.join(os2.homedir(), ".claude", "plugins", "cache");
  const found = [];
  let catalogs = [];
  try {
    catalogs = fs2.readdirSync(cache);
  } catch {
  }
  for (const catalog of catalogs) {
    const root = path2.join(cache, catalog, "agent-mailbox");
    let versions;
    try {
      versions = fs2.readdirSync(root);
    } catch {
      continue;
    }
    for (const version of versions) {
      const bin = path2.join(root, version, "bin", "mbox");
      if (fs2.existsSync(bin)) found.push({ version, bin });
    }
  }
  found.sort((a, b) => newestFirst(a.version, b.version));
  return found[0]?.bin ?? "mbox";
}
function mbox(args) {
  const env = { ...process.env, AGENT_MAILBOX_SESSION: SESSION_LABEL };
  delete env.CLAUDE_CODE_SESSION_ID;
  const r = spawnSync(findMbox(), args, {
    env,
    encoding: "utf8",
    timeout: 2e4,
    cwd: os2.homedir()
  });
  return {
    ok: r.status === 0,
    out: (r.stdout || "").trim(),
    err: (r.stderr || r.error?.message || "").trim()
  };
}
var myUser = null;
function mailboxUser() {
  if (myUser) return myUser;
  const r = mbox(["whoami"]);
  const m = /^([a-z0-9_-]+)\./i.exec(r.out.split("\n")[0] || "");
  if (m?.[1]) myUser = m[1];
  return myUser;
}
function fail(reason) {
  return {
    isError: true,
    content: [{ type: "text", text: reason }],
    structuredContent: { sent: false, reason }
  };
}
function unexpected(e) {
  return fail(`wou-bell failed: ${e instanceof Error ? e.message : String(e)}`);
}
function sent(result) {
  const structuredContent = { sent: true, ...result };
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent
  };
}
function optional(v) {
  if (v === void 0 || v === null) return void 0;
  return typeof v === "string" ? v.trim() : "";
}
function errCode(e) {
  const code = typeof e === "object" && e !== null ? e.code : void 0;
  return typeof code === "string" ? code : "error";
}
async function ringSocket(wakeId, askId) {
  const reg = readRegistration(wakeId);
  if (!reg) return `no session with wake id ${wakeId} is running on this Mac`;
  try {
    const payload = inboxLines(
      reg.endpoint,
      doorbellText(askId),
      { sid: wakeId },
      { lead: DOORBELL_LEAD, name: DOORBELL_NAME, from: DOORBELL_FROM }
    );
    await postToSocket(reg.endpoint.path, payload);
    return null;
  } catch (e) {
    const code = errCode(e);
    if (code === "ENOENT" || code === "ECONNREFUSED") {
      try {
        fs2.rmSync(reg.file, { force: true });
      } catch {
      }
      return `session ${wakeId} is not running on this Mac (${code}; its registration was removed)`;
    }
    return `could not post to session ${wakeId}'s inbox socket (${code})`;
  }
}
function ringMailbox(to, askId) {
  const user = mailboxUser();
  if (!user) return "mbox is not configured on this machine (mbox whoami failed)";
  if (to.split(".")[0] !== user) return `refused: ${to} is not a mailbox address of ${user}`;
  const body = `Your ask ${askId} on the "Waiting on you" page was answered or marked not needed. Read it from the page's store (ArtifactData query, collection asks, doc ${askId}) and act on what the row says. This mail is only a doorbell: the answer itself is in the store.`;
  const r = mbox(["send", to, "--subject", `Answered: ${askId}`, body]);
  if (!r.ok) return `mbox send failed: ${r.err || r.out || "unknown error"}`;
  return sent({ route: "mailbox", to, ask_id: askId, message: r.out.split("\n").pop() });
}
async function ring(args) {
  const a = typeof args === "object" && args !== null ? args : {};
  const askId = optional(a.ask_id) ?? "";
  const wakeId = optional(a.wake_id);
  const to = optional(a.to);
  if (!ASK_ID.test(askId)) return fail("ask_id must be letters, digits and -");
  if (wakeId === void 0 && to === void 0) return fail("give wake_id, to, or both");
  if (wakeId !== void 0 && !isWakeId(wakeId))
    return fail("wake_id must be letters, digits and -, at most 128 characters");
  if (to !== void 0 && !ADDR.test(to))
    return fail("to must be a mailbox address like user.host.label");
  let socketWhy;
  if (wakeId !== void 0) {
    const why = await ringSocket(wakeId, askId);
    if (why === null) return sent({ route: "socket", wake_id: wakeId, ask_id: askId });
    socketWhy = why;
  }
  if (to === void 0) return fail(socketWhy ?? "give wake_id, to, or both");
  const r = ringMailbox(to, askId);
  if (typeof r === "string") return fail(socketWhy ? `${socketWhy}; and ${r}` : r);
  if (socketWhy) r.structuredContent.socket_failed = socketWhy;
  if (wakeId !== void 0) r.structuredContent.wake_id = wakeId;
  r.content = [{ type: "text", text: JSON.stringify(r.structuredContent) }];
  return r;
}
var TOOLS = [
  {
    name: "ring",
    description: "Wake the agent session that asked a question on the Waiting on you page, so it reads the answer: through its inbox socket on this Mac (wake_id), else through the agent mailbox (to). Give wake_id, to, or both. Sends a fixed message with no answer text.",
    inputSchema: {
      type: "object",
      properties: {
        ask_id: { type: "string", description: "The row's document id in the asks collection" },
        wake_id: {
          type: "string",
          description: "The asking session's wake id (the row's wake_id): its Claude Code session id"
        },
        to: {
          type: "string",
          description: "The asking session's mailbox address (the row's reply_to)"
        }
      },
      // At least one of wake_id and to is required. Said in the description, not as a top-level
      // anyOf, which some MCP clients reject in a tool's input schema.
      required: ["ask_id"],
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      properties: {
        sent: { type: "boolean" },
        route: { type: "string", enum: ["socket", "mailbox"] },
        ask_id: { type: "string" },
        wake_id: { type: "string" },
        to: { type: "string" },
        message: { type: "string" },
        socket_failed: { type: "string" },
        reason: { type: "string" }
      },
      required: ["sent"]
    },
    annotations: {
      title: "Ring the asking session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  }
];
function write(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}
async function handle(line) {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return write({ id: null, error: { code: -32700, message: "parse error" } });
  }
  const msg = typeof parsed === "object" && parsed !== null ? parsed : {};
  const { id, method, params } = msg;
  if (id === void 0 || id === null) return;
  switch (method) {
    case "initialize":
      return write({
        id,
        result: {
          protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: NAME, version: VERSION }
        }
      });
    case "ping":
      return write({ id, result: {} });
    case "tools/list":
      return write({ id, result: { tools: TOOLS } });
    case "tools/call":
      if (params?.name !== "ring")
        return write({
          id,
          error: { code: -32602, message: `unknown tool ${String(params?.name)}` }
        });
      return write({ id, result: await ring(params.arguments).catch(unexpected) });
    default:
      return write({
        id,
        error: { code: -32601, message: `method not found: ${String(method)}` }
      });
  }
}
createInterface({ input: process.stdin }).on("line", (line) => {
  handle(line).catch((e) => {
    process.stderr.write(`wou-bell: ${e instanceof Error ? e.message : String(e)}
`);
  });
});
export {
  DOORBELL_FROM,
  DOORBELL_LEAD,
  DOORBELL_NAME,
  doorbellText,
  findMbox,
  ring
};
