# Waiting on you

A Claude Code plugin that gives each claude.ai account one pinned page, "Waiting on you", where
sessions post what they need from the person: decisions, approvals, account steps, and FYIs they
must not miss. The person answers on the page; sessions read the answers from the page's
database. Asks are marked **blocking** (the session has stopped that work) or **going ahead**
(the session picked a default and carried on), so the person can see at a glance what is holding
work up.

## What it contains

- `skills/waiting-on-you/`: the skill sessions follow (`SKILL.md`), and the page they publish
  once per account (`asks-page.html`).
- `wou-bell`, an optional local MCP server for the Claude desktop app (source `src/bell.ts`,
  built into `dist/wou-bell.mjs`; its installer is `skills/waiting-on-you/bell/`). When the person
  answers in the desktop app, the page calls it, and it sends one fixed doorbell message to the
  asking session, which wakes it: straight into the session's Claude Code inbox socket when the
  session runs on the same Mac (no mailbox needed), else through the agent mailbox. The message
  carries no answer text, only the ask's id. Through the mailbox, it refuses any address outside
  the mailbox user this machine runs as.
- `hooks/` and `bin/wou-hook` (source `src/hook.ts`, built into `dist/wou-hook.mjs`): a
  session-start reminder that asks for the person go on the page, which also tells the session
  its wake id and registers its inbox socket for the doorbell in
  `$XDG_STATE_HOME/waiting-on-you/sessions/` (default `~/.local/state`; owner-only, and the file
  holds the session's messaging token); the session-end hook removes it.

## Install

```sh
claude plugin marketplace add jpslav/agent-mailbox
claude plugin install waiting-on-you@agent-mailbox
```

The first session that needs the page creates it, pins it, and says where it is. Nothing else is
required.

**The doorbell (optional, macOS desktop app only).** Without it, sessions still read answers at
their next turn; with it, an answer wakes the asking session at once. It needs:

1. a one-time step on each Mac the person answers from: in Terminal.app, run
   `python3 <plugin folder>/skills/waiting-on-you/bell/install-desktop.py` and quit Claude when it
   says so. It copies the bell to `~/.local/share/waiting-on-you/` (a path that survives plugin
   updates), adds it to the desktop app's config while the app is closed, and reopens the app. A
   session that finds the bell missing adds this step to the page with the full path filled in.
   It also needs Node.js 18 or newer, which the bell and the hooks run on;
2. only to wake sessions running on other machines: the `agent-mailbox` plugin from the same
   marketplace, set up with a mailbox account (see the top-level README). Sessions on the Mac the
   person answers from are woken without it.

## Requirements and limits

- The page uses artifact capabilities (a database, the viewer's identity, and, for the doorbell, a
  local MCP server). An account or organization without them can't create the page.
- The doorbell rings only from the desktop app on a Mac. From a browser or a phone, answers are
  still saved and read at the session's next turn. Without a mailbox, it reaches only sessions
  running on that Mac.
- Each account's page is private to it. A session can't post to a coworker's page; it asks them
  by chat or mailbox instead.
