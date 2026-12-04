#!/usr/bin/env python3
"""Local Codex notification routing. No Homebrew dependency or shell callbacks.

Work: codex://threads/<session_id>; IDE: receiving window's Codex URI handler.
Session metadata is a fallback; an explicit per-thread override handles a chat
opened in a different app after creation (see notification-routing.json).
"""
import argparse
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import time
import urllib.request
import uuid

UUID = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$", re.I)
HOME = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex")))
TITLES = {"Stop": "Codex: Finished", "PermissionRequest": "Codex: Approval required",
          "PreToolUse": "Codex: Needs your input"}


def log(**fields):
    directory = HOME / "hooks"
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    p = directory / "notification-routing.log"
    # No message contents, tokens, environment dumps, or transcript contents.
    with p.open("a") as f:
        os.chmod(p, 0o600)
        f.write(json.dumps({"time": time.time(), **fields}) + "\n")


def metadata(payload):
    p = payload.get("transcript_path")
    if not p:
        import sqlite3
        try:
            with sqlite3.connect(f"file:{HOME / 'state_5.sqlite'}?mode=ro", uri=True) as db:
                row = db.execute("SELECT rollout_path FROM threads WHERE id=?", (payload["session_id"],)).fetchone()
                p = row[0] if row else None
        except (OSError, sqlite3.Error):
            pass
    if p:
        try:
            with Path(p).open() as f:
                return json.loads(f.readline()).get("payload", {})
        except (OSError, ValueError):
            pass
    return {}


def destination(payload, meta, env):
    try:
        settings = json.loads((HOME / "hooks/notification-routing.json").read_text())
    except (OSError, ValueError):
        settings = {}
    override = settings.get("threads", {}).get(payload["session_id"], {})
    app = override.get("app") or env.get("CODEX_NOTIFICATION_APP")
    origin = str(env.get("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "")).lower()
    saved = str(meta.get("originator", "")).lower()
    if not app:
        if "desktop" in origin or "work" in origin:
            app = "work"
        elif "work" in saved or "desktop" in saved:
            app = "work"
        elif "vscode" in origin or "vscode" in saved or env.get("VSCODE_IPC_HOOK_CLI"):
            app = "vscode"
        else:
            raise ValueError("Cannot identify conversation app; set a per-thread destination")
    if app not in ("work", "vscode"):
        raise ValueError("Unknown destination app")
    result = {"app": app, "thread_id": payload["session_id"]}
    host = override.get("host_id") or settings.get("work_host_id")
    if app == "work" and host:
        if not isinstance(host, str) or not re.fullmatch(r"[a-z0-9:._-]{1,180}", host, re.I):
            raise ValueError("Invalid Work host id")
        result["host_id"] = host
    return result


def ancestors():
    pid = os.getpid()
    result = []
    for _ in range(24):
        if pid <= 1 or pid in result:
            break
        result.append(pid)
        try:
            if sys.platform.startswith("linux"):
                pid = int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[1])
            else:
                pid = int(subprocess.check_output(["/bin/ps", "-p", str(pid), "-o", "ppid="], text=True, timeout=1).strip())
        except (OSError, ValueError, subprocess.SubprocessError):
            break
    return result


def session_endpoint(target, cwd, env, pids):
    root = Path.home() / ".remote-notifier"
    # Environment scoped to a VS Code terminal is authoritative.
    if env.get("REMOTE_NOTIFIER_PORT") and env.get("REMOTE_NOTIFIER_TOKEN"):
        return {"port": int(env["REMOTE_NOTIFIER_PORT"]), "token": env["REMOTE_NOTIFIER_TOKEN"]}
    for pid in pids:
        try:
            info = json.loads((root / "sessions" / f"{pid}.json").read_text())
            if info["pid"] == pid:
                return info
        except (OSError, ValueError, KeyError):
            pass
    # Work can use any local VS Code bridge: clicking never focuses that window.
    # IDE hooks must not silently pick another window's global session.json.
    if target["app"] == "work":
        return json.loads((root / "session.json").read_text())
    raise ValueError("No Router for this extension host; reload its VS Code window")


def bundled_notifier():
    candidates = []
    for ext in (Path.home() / ".vscode/extensions").glob("ddyndo.remote-notifier-*"):
        binary = ext / "dist/vendor/mac.noindex/terminal-notifier.app/Contents/MacOS/terminal-notifier"
        if binary.is_file() and os.access(binary, os.X_OK):
            try:
                version = tuple(int(x) for x in json.loads((ext / "package.json").read_text())["version"].split("."))
                candidates.append((version, binary))
            except (OSError, ValueError, KeyError):
                pass
    if not candidates:
        raise ValueError("Remote Notifier's bundled notifier is not installed")
    return str(max(candidates, key=lambda x: x[0])[1])


def native_work_notification(target, title, message):
    return [bundled_notifier(), "-title", title, "-message", message,
            "-group", "codex-hook-" + str(uuid.uuid4()), "-timeout", "0", "-json", "true",
            "-sound", "Glass" if title == TITLES["Stop"] else "Ping"]


def work_conversation_uri(target):
    from urllib.parse import urlencode
    if target.get("app") != "work" or not UUID.fullmatch(target.get("thread_id", "")):
        raise ValueError("Invalid Work conversation destination")
    uri = f"codex://threads/{target['thread_id']}"
    if target.get("host_id"):
        if not re.fullmatch(r"[a-z0-9:._-]{1,180}", target["host_id"], re.I):
            raise ValueError("Invalid Work host id")
        uri += "?" + urlencode({"hostId": target["host_id"]})
    return uri


def work_notification_worker(request):
    """Wait outside the hook timeout, then handle either body or Show clicks.

    terminal-notifier 1.7.2 calls its -open handler only for contentsClicked.
    Its default Show action produces actionClicked and otherwise does nothing.
    See julienXX/terminal-notifier tag 1.7.2 AppDelegate.m lines 417-456.
    """
    target = request["target"]
    uri = work_conversation_uri(target)
    argv = native_work_notification(target, request["title"], request["message"])
    log(result="native_waiting", target=target, group=argv[argv.index("-group") + 1])
    # A present notification remains actionable until opened/dismissed. Passing
    # -timeout 0 enables waiting without scheduling the helper's removal timer.
    result = subprocess.run(argv,
                            stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if result.returncode:
        log(result="native_helper_failed", target=target, exit_code=result.returncode)
        return
    event = json.loads(result.stdout)
    activation = event.get("activationType")
    log(result="native_event", target=target, activation_type=activation)
    # These notifications have no reply field or custom action buttons: the
    # default macOS action (localized Show) means open the conversation.
    if activation not in ("contentsClicked", "actionClicked"):
        return
    opened = subprocess.run(["/usr/bin/open", "-b", "com.openai.codex", uri],
                            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=10)
    log(result="conversation_open_requested", target=target, exit_code=opened.returncode)


def dispatch(payload, dry_run=False):
    thread = payload.get("session_id", "")
    if not isinstance(thread, str) or not UUID.fullmatch(thread):
        raise ValueError("Missing or invalid session_id")
    event = payload.get("hook_event_name")
    if event not in TITLES:
        return
    meta = metadata(payload)
    # Worker completions are not separate user conversations.
    if isinstance(meta.get("source"), dict) and "subagent" in meta["source"]:
        return
    target = destination(payload, meta, os.environ)
    cwd = payload.get("cwd") or meta.get("cwd") or os.getcwd()
    message = f"{socket.gethostname().split('.')[0]}: {Path(cwd).name}"
    if sys.platform == "darwin" and target["app"] == "work":
        argv = native_work_notification(target, TITLES[event], message)
        if dry_run:
            return {"transport": "bundled-notifier", "target": target, "argv": argv}
        # A detached worker outlives the five-second hook invocation while the
        # bundled helper waits for one notification's click/dismissal/timeout.
        worker = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--work-worker"],
                                  stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True,
                                  text=True)
        worker.stdin.write(json.dumps({"target": target, "title": TITLES[event], "message": message}))
        worker.stdin.close()
    else:
        info = session_endpoint(target, cwd, os.environ, ancestors())
        port = info["port"]
        if not isinstance(port, int) or not 1 <= port <= 65535:
            raise ValueError("Invalid Router port")
        if dry_run:
            return {"transport": "remote-notifier", "target": target, "port": port}
        body = {"message": message, "title": TITLES[event], "display_hint": "system", "codex": target}
        request = urllib.request.Request(f"http://127.0.0.1:{port}/notify", data=json.dumps(body).encode(),
                    headers={"Content-Type": "application/json", "Authorization": f"Bearer {info['token']}"})
        # Local IPC must never go through an HTTP proxy.
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=3) as response:
            if not json.load(response).get("ok"):
                raise ValueError("Router rejected the notification")
    log(event=event, target=target, result="sent")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--work-worker", action="store_true")
    args = parser.parse_args()
    try:
        payload = json.load(sys.stdin)
        if args.work_worker:
            work_notification_worker(payload)
            return 0
        result = dispatch(payload, args.dry_run)
        if args.dry_run:
            print(json.dumps(result))
    except Exception as exc:
        log(result="error", error=str(exc))
        # Notification failure must not veto a Codex tool or stop the agent.
        if args.dry_run:
            print(str(exc), file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
