# Remote for Claude Code

> Unofficial community extension, not made or endorsed by Anthropic. Previously named "Sound Notifier for Claude Code".

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/masdeveloper.vscode-claude-sound-notifier?label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=masdeveloper.vscode-claude-sound-notifier)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/masdeveloper.vscode-claude-sound-notifier)](https://marketplace.visualstudio.com/items?itemName=masdeveloper.vscode-claude-sound-notifier)

Leave your desk while Claude Code works: follow your sessions live from your phone, **Allow** or **Deny** its permission requests there, send it new messages, and get a push notification or a sound when it needs you.

- 📱 **Remote**: pair your phone with a QR code. End-to-end encrypted through a relay you host
- ✋ **Approvals**: answer permission requests from the phone, or in VS Code, whichever comes first
- 💬 **Prompts**: continue a session or start a new one from the phone

- 🔔 **Approval needed**: two rising notes when Claude is waiting on a permission prompt
- ✅ **Done**: a short arpeggio when Claude finishes its turn
- 💤 **Idle** (optional): a soft tap when Claude has been waiting for your input for a while
- 🪟 **Window-aware**: each VS Code window only reacts to Claude sessions inside its own workspace
- 🔇 **One-click mute** from the status bar
- 🎵 Built-in sounds are synthesized in code (no third-party audio), or use your own `.wav`

Works with both the Claude Code VS Code extension and the `claude` CLI, on Linux, macOS and Windows.

## How it works

Claude Code doesn't expose an API to other extensions, but it does run **[hooks](https://docs.claude.com/en/docs/claude-code/hooks)** (shell commands) on lifecycle events. The extension uses them as a bridge:

```mermaid
flowchart LR
    A[Claude Code<br/>VS Code or CLI] -- "Stop / PermissionRequest / Notification<br/>JSON on stdin" --> B[hook.js]
    B -- "atomic write" --> C[(~/.claude/claude-sound-notifier/events/*.json)]
    C -- "fs.watch" --> D[VS Code extension]
    D -- "paplay / afplay / PowerShell" --> E((🔊))
```

1. **Hook registration**: on first run the extension offers to add three hooks to `~/.claude/settings.json` (`Stop`, `PermissionRequest`, `Notification`). Existing hooks are preserved and a backup is written to `settings.json.bak-sound-notifier`.
2. **Event capture**: `hook.js` reads the hook payload from stdin and writes it to the events folder (write-to-temp, then rename, so readers never see partial files). It never prints or fails loudly, so it can't interfere with Claude.
3. **Routing**: every open VS Code window watches the folder. A window only handles events whose `cwd` is inside one of its workspace folders, and **claims** an event with an atomic `rename`, so the sound plays exactly once even with several windows open.
4. **Playback**: the extension host has no audio API, so sounds are played through the OS's own player: `paplay` → `pw-play` → `aplay` on Linux, `afplay` on macOS, `System.Media.SoundPlayer` on Windows.

A single approval can fire both `PermissionRequest` and `Notification`, so events are debounced per category.

## Remote: follow Claude from your phone (preview)

Pair your phone with a QR code and watch your Claude Code sessions live: prompts, answers, tool calls and results. When Claude asks for permission, **Allow** or **Deny** it from the phone (the VS Code dialog still works: whichever answers first wins). Push notifications tell you when Claude needs you or finishes while you're away from VS Code. You can also **send messages** to continue a session, or **start a new session** in one of the window's folders, right from the phone.

> Sessions continued from the phone run in a separate Claude Code process (Claude Agent SDK) on this computer. The first time, the extension downloads the Agent SDK (~14 MB) from the npm registry into `~/.claude/claude-sound-notifier/agent-sdk`, pinned to a tested version and verified by hash. The VS Code panel doesn't see those turns live: reopen the session from the panel's history to continue it there. Avoid typing in the same session on both sides at once, since that splits the conversation (the app warns you).

1. Host a relay ([instructions](https://github.com/Miguel-Silva-Alves/vscode-claude-sound-notifier/tree/main/relay)), or use one you trust. It only ever sees encrypted data.
2. Run **Claude Remote: Pair Phone**, enter the relay's `https://` URL, and scan the QR code with your phone's camera.
3. In the app, tap **Enable notifications**. On iPhone, first use **Share → Add to Home Screen** and open the app from there (iOS 16.4+).

| Setting | Description |
| --- | --- |
| `claudeSoundNotifier.remote.relayUrl` | `https://` address of your relay |
| `claudeSoundNotifier.remote.relayToken` | Access token, if the relay requires one |
| `claudeSoundNotifier.remote.approvals` | Send permission requests to the phone (default `true`) |
| `claudeSoundNotifier.remote.approvalTimeout` | Seconds a request stays answerable from the phone (default `300`) |
| `claudeSoundNotifier.remote.pushWhenFocused` | Also push while this VS Code window is focused (default `false`) |
| `claudeSoundNotifier.remote.allowPrompts` | Let paired phones send messages to Claude (default `true`) |
| `claudeSoundNotifier.remote.permissionMode` | Permission mode for sessions sent from the phone: follow your Claude Code settings (default), ask for everything, accept file edits, or **Auto** (a classifier decides, the phone is asked only when it can't). The VS Code panel's mode does not apply to them |
| `claudeSoundNotifier.remote.claudePath` | Claude Code executable for phone-driven sessions. Empty: the Claude Code extension's binary or the `claude` CLI |

Only sessions inside the window's workspace folders are shared, unless `claudeSoundNotifier.scope` is `all`. **Claude Remote: Unpair All Devices** revokes every phone.

## Requirements

- Claude Code (VS Code extension or CLI)
- `node` on your `PATH` (it runs the hook script)
- Linux only: `paplay`, `pw-play` or `aplay` (preinstalled on most desktops)

## Usage

1. Install the extension from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=masdeveloper.vscode-claude-sound-notifier) (or run `code --install-extension masdeveloper.vscode-claude-sound-notifier`) and click **Install** on the prompt, or run **Claude Remote: Install Claude Code Hooks** from the Command Palette.
2. Restart any running Claude Code sessions so they load the new hooks.
3. Run **Claude Remote: Test Sounds** to check your audio.

| Command | What it does |
| --- | --- |
| `Claude Remote: Install Claude Code Hooks` | Adds the hooks to `~/.claude/settings.json` |
| `Claude Remote: Uninstall Claude Code Hooks` | Removes only this extension's hooks |
| `Claude Remote: Toggle Sound` | Mutes/unmutes (also: click the 🔔 in the status bar) |
| `Claude Remote: Test Sounds` | Plays every sound once |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSoundNotifier.enabled` | `true` | Master switch |
| `claudeSoundNotifier.volume` | `70` | 0–100 (not supported on Windows or `aplay`) |
| `claudeSoundNotifier.repeat` | `1` | How many times each sound plays per event (1–10) |
| `claudeSoundNotifier.scope` | `workspace` | `workspace`: only sessions in this window's folders. `all`: every session on the machine |
| `claudeSoundNotifier.onlyWhenWindowUnfocused` | `false` | Stay quiet while you're looking at VS Code |
| `claudeSoundNotifier.permission.enabled` / `.sound` | `true` / `default` | Approval-needed sound |
| `claudeSoundNotifier.done.enabled` / `.sound` | `true` / `default` | Response-finished sound |
| `claudeSoundNotifier.idle.enabled` / `.sound` | `false` / `default` | Waiting-for-input sound |

`*.sound` accepts `default`, `none`, or a path to a `.wav` file (`~` is expanded).

## Development

```bash
npm install
npm run compile      # or: npm run watch
npm run sounds       # regenerate media/*.wav
```

Press **F5** in VS Code to launch an Extension Development Host. To build a `.vsix`:

```bash
npm run package
code --install-extension vscode-claude-sound-notifier-0.2.0.vsix
```

### Project layout

```
src/
  extension.ts      activation, commands, status bar, event → sound routing
  eventWatcher.ts   watches the events folder; claims events atomically across windows
  hookInstaller.ts  safely merges/removes hooks in ~/.claude/settings.json
  soundPlayer.ts    cross-platform playback via the OS's audio CLI
  paths.ts          shared file locations
resources/hook.js   the script Claude Code runs on each hook
scripts/generate-sounds.js  synthesizes the built-in WAV files
```

## Uninstalling

Removing the extension cleans up after itself: the next time VS Code starts, it removes this extension's hooks from `~/.claude/settings.json` and deletes `~/.claude/claude-sound-notifier`. To stop the sounds without uninstalling, run **Claude Remote: Uninstall Claude Code Hooks**.

## License

MIT. Not affiliated with or endorsed by Anthropic.
