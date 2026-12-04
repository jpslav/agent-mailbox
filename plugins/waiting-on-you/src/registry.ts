// The doorbell's registrations: one file per running Claude Code session on this machine, saying
// where its inbox socket is, so the bell can post to it without the agent mailbox.
//
//   <state>/waiting-on-you/sessions/<wake id>.json   {"socket": path, "token"?: token, "created_at": iso}
//
// <state> is $XDG_STATE_HOME when it is an absolute path, else ~/.local/state. The directory is
// mode 0700 and each file 0600 (a file can hold the session's messaging token), written atomically.
// The session-start hook writes a session's file, the session-end hook removes it, and the bell
// removes one whose socket is gone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENDPOINT_KIND, type InboxEndpoint } from '../../../src/agents/claude-inbox.js';
import type { Env } from '../../../src/core/types.js';

/** A wake id: Claude Code's session id. Letters, digits and `-` only, so it names one file. */
export const WAKE_ID_RE = /^[A-Za-z0-9-]{1,128}$/;

export const isWakeId = (v: unknown): v is string => typeof v === 'string' && WAKE_ID_RE.test(v);

/** `<state>/waiting-on-you/sessions`, with <state> from XDG_STATE_HOME (absolute) or ~/.local/state. */
export function sessionsDir(env: Env = process.env): string {
  const xdg = env.XDG_STATE_HOME;
  const state = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.local', 'state');
  return path.join(state, 'waiting-on-you', 'sessions');
}

/**
 * Where the bell looks: the XDG directory first, then the default one. The desktop app starts
 * the bell with its own environment, which may not carry the XDG_STATE_HOME a session's shell
 * had; looking in both keeps a session reachable either way.
 */
export function lookupDirs(env: Env = process.env): string[] {
  const dirs = [sessionsDir(env), sessionsDir({ ...env, XDG_STATE_HOME: '' })];
  return [...new Set(dirs)];
}

function registrationPath(dir: string, wakeId: string): string {
  if (!isWakeId(wakeId)) throw new Error('invalid wake id');
  return path.join(dir, `${wakeId}.json`);
}

/** Write (or replace) a session's registration. Throws on an invalid id or a failed write. */
export function writeRegistration(
  wakeId: string,
  endpoint: InboxEndpoint,
  env: Env = process.env,
  now: Date = new Date(),
): string {
  const dir = sessionsDir(env);
  const file = registrationPath(dir, wakeId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(dir), 0o700); // waiting-on-you/
  fs.chmodSync(dir, 0o700);
  const body = {
    socket: endpoint.path,
    ...(endpoint.token ? { token: endpoint.token } : {}),
    created_at: now.toISOString(),
  };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(body) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return file;
}

/** Remove a session's registration from every directory the bell looks in. */
export function removeRegistration(wakeId: string, env: Env = process.env): void {
  for (const dir of lookupDirs(env)) fs.rmSync(registrationPath(dir, wakeId), { force: true });
}

/** A registration found on disk, with the file it came from. */
export interface FoundRegistration {
  file: string;
  endpoint: InboxEndpoint;
}

/** The registration for a wake id, or null when no directory has a usable one. */
export function readRegistration(wakeId: string, env: Env = process.env): FoundRegistration | null {
  for (const dir of lookupDirs(env)) {
    const file = registrationPath(dir, wakeId);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue; // absent or unreadable: try the next directory
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    // Untrusted file contents: each field is checked before use.
    const r = parsed as { socket?: unknown; token?: unknown };
    if (typeof r.socket !== 'string' || !path.isAbsolute(r.socket)) continue;
    const token = typeof r.token === 'string' && r.token ? r.token : null;
    return { file, endpoint: { kind: ENDPOINT_KIND, path: r.socket, token } };
  }
  return null;
}
