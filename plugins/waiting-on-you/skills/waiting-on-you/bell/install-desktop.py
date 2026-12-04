#!/usr/bin/env python3
"""Register wou-bell with the Claude desktop app on this Mac, so the Waiting on you page can ring.

  install-desktop.py --check    report only: exit 0 set up (or not applicable), 1 needs setup,
                                2 set up but the installed copy differs from this one
  install-desktop.py --refresh  copy the plugin's dist/wou-bell.mjs over the installed copy; touches nothing
                                else (no app config, no quitting), so a session may run it
  install-desktop.py            wait for the app to quit, install the copy, add the entry,
                                reopen the app

Run the last form in Terminal.app: the app's own Terminal panel closes with the app. The app
rewrites its config from memory while it runs, so an edit made then is lost.

The desktop app's config gets the path of a copy outside the plugin (under XDG_DATA_HOME, else
~/.local/share), because a plugin's folder changes with its version: an entry pointing into it
would break at the next plugin update. A changed copy takes effect at the app's next launch.

CLAUDE_DESKTOP_CONFIG points at another file for testing (no waiting, no reopening).
"""
import filecmp, json, os, shutil, subprocess, sys, time

H = os.path.expanduser("~")
TEST = os.environ.get("CLAUDE_DESKTOP_CONFIG")
CONFIG = TEST or H + "/Library/Application Support/Claude/claude_desktop_config.json"
APP = "/Applications/Claude.app"
# The built bell (plugins/waiting-on-you/dist/wou-bell.mjs, bundled from src/bell.ts by
# scripts/build.mjs): this file is in skills/waiting-on-you/bell/, three levels below the plugin.
SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "dist", "wou-bell.mjs")
SRC = os.path.normpath(SRC)
DATA = os.environ.get("XDG_DATA_HOME") or H + "/.local/share"
BELL = os.path.join(DATA, "waiting-on-you", "wou-bell.mjs")
# Stable locations only: an fnm/nvm shell path on PATH disappears with its shell.
NODES = [H + "/.local/share/fnm/aliases/default/bin/node",
         H + "/Library/Application Support/fnm/aliases/default/bin/node",
         "/opt/homebrew/bin/node", "/usr/local/bin/node", H + "/.volta/bin/node"]


def load():
    if not os.path.exists(CONFIG):
        return {}
    with open(CONFIG) as fh:
        d = json.load(fh)
    if not isinstance(d, dict):
        sys.exit("Not a JSON object, left alone: " + CONFIG)
    return d


def entry(d):
    return (d.get("mcpServers") or {}).get("wou-bell") or {}


def is_set_up(d):
    e = entry(d)
    return os.access(e.get("command") or "", os.X_OK) and any(os.path.exists(a) for a in e.get("args") or [])


def uses_copy(d):
    return BELL in (entry(d).get("args") or [])


def copy_is_current():
    return os.path.exists(BELL) and filecmp.cmp(SRC, BELL, shallow=False)


def install_copy():
    os.makedirs(os.path.dirname(BELL), exist_ok=True)
    tmp = BELL + ".tmp"
    shutil.copyfile(SRC, tmp)
    os.replace(tmp, BELL)


def running():
    exe = APP + "/Contents/MacOS/Claude"
    out = subprocess.run(["ps", "-axo", "command="], capture_output=True, text=True).stdout
    return any(l == exe or l.startswith(exe + " ") for l in out.splitlines())


if (sys.platform != "darwin" and not TEST) or not (TEST or os.path.isdir(APP)):
    print("Not applicable: no Claude desktop app on this Mac.")
    sys.exit(0)
if not os.path.exists(SRC):
    sys.exit("Missing: " + SRC)
args = sys.argv[1:]
d = load()

if "--refresh" in args:
    if not uses_copy(d):
        sys.exit("wou-bell is not installed from " + BELL + "; run this script without options.")
    install_copy()
    print("Refreshed " + BELL + ". It takes effect at the app's next launch.")
    sys.exit(0)

if is_set_up(d) and uses_copy(d):
    if copy_is_current():
        print("wou-bell is already set up.")
        sys.exit(0)
    if "--check" in args:
        print("wou-bell is set up, but its installed copy is out of date: run with --refresh.")
        sys.exit(2)
    install_copy()
    print("Refreshed " + BELL + ". It takes effect at the app's next launch.")
    sys.exit(0)
if "--check" in args:
    if is_set_up(d):
        print("wou-bell is set up from another path, which a plugin update can break: run this script to move it to " + BELL + ".")
    else:
        print("wou-bell is not set up in the desktop app on this Mac.")
    sys.exit(1)

node = next((n for n in NODES if os.access(n, os.X_OK)), None)
if not node:
    sys.exit("No node found in: " + ", ".join(NODES))
if not os.path.isdir(os.path.dirname(CONFIG)):
    sys.exit("Open the Claude app once first; its folder doesn't exist yet.")

if not TEST:
    if running():
        print("Waiting for you to quit Claude (Cmd+Q). This interrupts its running sessions...", flush=True)
    while running():
        time.sleep(1)
    time.sleep(2)  # let any final write land

install_copy()
d = load()
before = {k: v for k, v in d.items() if k != "mcpServers"}
others = {k: v for k, v in (d.get("mcpServers") or {}).items() if k != "wou-bell"}
if os.path.exists(CONFIG):
    shutil.copy2(CONFIG, CONFIG + ".before-wou-bell")
d["mcpServers"] = {**others, "wou-bell": {"command": node, "args": [BELL]}}
tmp = CONFIG + ".tmp-wou-bell"
with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
    json.dump(d, fh, indent=2, ensure_ascii=False)
os.replace(tmp, CONFIG)
c = load()
assert is_set_up(c) and uses_copy(c) and {k: v for k, v in c.items() if k != "mcpServers"} == before
assert {k: v for k, v in c["mcpServers"].items() if k != "wou-bell"} == others
print("Added wou-bell.")
if not TEST:
    subprocess.run(["open", "-a", APP])
