#!/usr/bin/env node

// plugins/waiting-on-you/src/hook.ts
import fs2 from "node:fs";

// src/agents/claude-inbox.ts
var ENDPOINT_KIND = "claude-inbox-socket";
function endpointFromEnv(env) {
  let p = env.CLAUDE_CODE_MESSAGING_SOCKET;
  if (typeof p !== "string" || !p) return null;
  if (p.startsWith("uds:")) {
    try {
      p = decodeURIComponent(p.slice(4));
    } catch {
      return null;
    }
  }
  if (!p.startsWith("/")) return null;
  const token = typeof env.CLAUDE_CODE_MESSAGING_TOKEN === "string" && env.CLAUDE_CODE_MESSAGING_TOKEN ? env.CLAUDE_CODE_MESSAGING_TOKEN : null;
  return { kind: ENDPOINT_KIND, path: p, token };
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
function writeRegistration(wakeId, endpoint, env = process.env, now = /* @__PURE__ */ new Date()) {
  const dir = sessionsDir(env);
  const file = registrationPath(dir, wakeId);
  fs.mkdirSync(dir, { recursive: true, mode: 448 });
  fs.chmodSync(path.dirname(dir), 448);
  fs.chmodSync(dir, 448);
  const body = {
    socket: endpoint.path,
    ...endpoint.token ? { token: endpoint.token } : {},
    created_at: now.toISOString()
  };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(body) + "\n", { mode: 384, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return file;
}
function removeRegistration(wakeId, env = process.env) {
  for (const dir of lookupDirs(env)) fs.rmSync(registrationPath(dir, wakeId), { force: true });
}

// plugins/waiting-on-you/src/hook.ts
var NO_ROUTE = "Waiting on you doorbell: this session has no inbox socket the doorbell can reach directly, so leave `wake_id` out of your ask rows; `reply_to` (your agent-mailbox address) is the only way the page can wake you.";
function reminder() {
  try {
    const md = fs2.readFileSync(new URL("../hooks/session-start.md", import.meta.url), "utf8");
    return md.replace(/\n+$/, "");
  } catch {
    return 'Waiting on you (plugin): put asks only the person can answer on their pinned "Waiting on you" page with the `waiting-on-you` skill.';
  }
}
function sessionStart(env) {
  const sid = env.CLAUDE_CODE_SESSION_ID;
  const endpoint = endpointFromEnv(env);
  let line = NO_ROUTE;
  if (isWakeId(sid) && endpoint) {
    try {
      writeRegistration(sid, endpoint, env);
      line = `Waiting on you doorbell: your wake id is ${sid}. Put it in each ask row you add as \`wake_id\`, so the page can wake this session when the person answers (on this Mac, without the agent mailbox).`;
    } catch {
      line = NO_ROUTE;
    }
  }
  return `${reminder()}

${line}
`;
}
function sessionEnd(env) {
  const sid = env.CLAUDE_CODE_SESSION_ID;
  if (isWakeId(sid)) removeRegistration(sid, env);
}
function main(argv, env) {
  const event = argv[0];
  if (event === "session-start") process.stdout.write(sessionStart(env));
  else if (event === "session-end") sessionEnd(env);
}
try {
  main(process.argv.slice(2), process.env);
} catch {
}
process.exitCode = 0;
