# Conversation-aware Codex notifications

This optional example routes Codex lifecycle notifications to the conversation in
VS Code or the Work desktop app. It requires Python 3 on macOS or Linux. It does
not change the extension's existing automatic tool configuration.

On macOS, Work notifications use the terminal-notifier bundled with the installed
Remote Notifier extension. A detached Python worker reads its JSON response and
opens the conversation for both a body click and Notification Center's Show
action. The worker is needed because terminal-notifier 1.7.2's
[`-open` handler only runs for body clicks](https://github.com/julienXX/terminal-notifier/blob/1.7.2/Terminal%20Notifier/AppDelegate.m#L417-L456).
It does not require a Homebrew notifier or a sender override.

IDE and remote notifications use the existing authenticated Router HTTP endpoint
and an optional destination field:

```json
{
  "title": "Codex: Finished",
  "message": "Task completed",
  "display_hint": "system",
  "codex": {
    "app": "vscode",
    "thread_id": "11111111-1111-4111-8111-111111111111"
  }
}
```

For `app: "vscode"`, the main extension focuses its receiving window and opens
the Codex conversation through that window's URI handler. For `app: "work"`,
it opens the desktop app's `codex://threads/<id>` link; an optional `host_id`
selects a remote Work host. The UI presenter validates these fields and does not
accept arbitrary destinations or commands.

The Router publishes private session records at
`~/.remote-notifier/sessions/<extension-host-pid>.json`. The script matches its
ancestor extension-host PID, or uses notification credentials inherited from an
integrated terminal. It does not use another window's shared `session.json`
for an IDE notification. Reload the IDE window after updating the Router so the
record exists. The original session file and `code-notify` CLI remain available.

## Install

Copy `notify.py` to the same Codex home on each execution host:

```sh
mkdir -p "${CODEX_HOME:-$HOME/.codex}/hooks"
cp examples/codex/notify.py "${CODEX_HOME:-$HOME/.codex}/hooks/notify.py"
```

Merge these entries into `hooks.json` in that Codex home. Replace previous Codex
notification handlers to avoid duplicate banners, and preserve unrelated hooks.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 \"${CODEX_HOME:-$HOME/.codex}/hooks/notify.py\"",
            "timeout": 5,
            "async": true
          }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 \"${CODEX_HOME:-$HOME/.codex}/hooks/notify.py\"",
            "timeout": 5,
            "async": true
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "(^|.*[._])request_user_input(_async)?$",
        "hooks": [
          {
            "type": "command",
            "command": "python3 \"${CODEX_HOME:-$HOME/.codex}/hooks/notify.py\"",
            "timeout": 5,
            "async": true
          }
        ]
      }
    ]
  }
}
```

[Review and trust the changed hooks](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks)
through Codex's hook review interface. Changed definitions are skipped until
trusted. Resume the conversation or restart its client if it still uses the old
configuration. The example does not alter hook trust settings.

## Routing limits and diagnostics

App detection uses the runtime originator and the session's saved originator.
Codex hooks do not identify which UI is currently viewing a shared session.
For a conversation moved between clients, set an explicit destination in
`~/.codex/hooks/notification-routing.json` (or the corresponding `CODEX_HOME`):

```json
{
  "threads": {
    "11111111-1111-4111-8111-111111111111": {
      "app": "work",
      "host_id": "remote-control:ENVIRONMENT-ID"
    }
  }
}
```

Use `"app": "vscode"` for the IDE and omit `host_id` for a local Work session.
The Work host ID is the one used by that app's remote connection. A top-level
`work_host_id` applies to Work destinations on that execution host.

Work and IDE URI formats were inspected against Work 26.1120.50957, the Codex
VS Code extension 26.930.61225, and VS Code 1.149.0. They are app-specific routes
and may need adjustment for future versions. Session transcript headers and the
optional SQLite fallback are also implementation details. If the destination
cannot be identified, the script logs the error instead of guessing a window.

Notifications have no automatic expiry. Each present Work notification has a
worker and a bundled helper process; they exit when it is opened, dismissed, or
removed from Notification Center. Opening consumes the notification. The script
logs destination IDs, click types, and errors under `hooks/notification-routing.log`,
but does not log message text or notification credentials.

Run the example's tests without sending real notifications:

```sh
python3 -m unittest discover -s examples/codex -p 'test_*.py'
```
