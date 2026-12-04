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
- `skills/waiting-on-you/bell/`: `wou-bell`, an optional local MCP server for the Claude desktop
  app. When the person answers in the desktop app, the page calls it, and it sends one fixed
  doorbell message through the agent mailbox to the asking session, which wakes it. The message
  carries no answer text, only the ask's id. It refuses any address outside the mailbox user this
  machine runs as.
- `hooks/`: a session-start reminder that asks for the person go on the page.

## Install

```sh
claude plugin marketplace add jpslav/agent-mailbox
claude plugin install waiting-on-you@agent-mailbox
```

The first session that needs the page creates it, pins it, and says where it is. Nothing else is
required.

**The doorbell (optional, macOS desktop app only).** Without it, sessions still read answers at
their next turn; with it, an answer wakes the asking session at once. It needs:

1. the `agent-mailbox` plugin from the same marketplace, set up with a mailbox account (see the
   top-level README);
2. a one-time step on each Mac the person answers from: in Terminal.app, run
   `python3 <plugin folder>/skills/waiting-on-you/bell/install-desktop.py` and quit Claude when it
   says so. It copies the bell to `~/.local/share/waiting-on-you/` (a path that survives plugin
   updates), adds it to the desktop app's config while the app is closed, and reopens the app. A
   session that finds the bell missing adds this step to the page with the full path filled in.

## Requirements and limits

- The page uses artifact capabilities (a database, the viewer's identity, and, for the doorbell, a
  local MCP server). An account or organization without them can't create the page.
- The doorbell rings only from the desktop app on a Mac. From a browser or a phone, answers are
  still saved and read at the session's next turn.
- Each account's page is private to it. A session can't post to a coworker's page; it asks them
  by chat or mailbox instead.
