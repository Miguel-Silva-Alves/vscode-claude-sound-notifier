# Changelog

## 0.3.2

- Questions with options (AskUserQuestion) can be answered from the phone: pick one or more options, or write your own answer. Before, the phone showed only Allow and Deny.
- Phone app: the keyboard no longer closes while typing a message. The message box was rebuilt each time the session list updated, which also dropped a word that autocorrect was finishing.
- Phone app: autocorrect, suggestions and automatic capitals are turned off in text fields, since messages to Claude are often code, paths and commands.

## 0.3.1

- New setting `claudeSoundNotifier.remote.permissionMode` (for example **Auto**) for sessions sent from the phone. Before, they asked for every tool, whatever mode the VS Code panel used.
- Sessions continued from the phone now always send a push notification when Claude finishes, even while VS Code has focus.
- Phone app: notifications stopped arriving when the installed app and a browser tab were both open. The window that loaded first told the computer that notifications were off.
- VS Code now says when the phone continues a session, because a tab already showing that session does not update. It offers to open the session.
- Phone app: approval requests are pinned to the bottom of the screen. Before, they appeared above a long session, out of view.
- Phone app: it disconnects a few seconds after going to the background, so the computer knows to send a push notification right away.
- Phone app: an app window and a browser tab of the same phone no longer knock each other offline every few seconds.

## 0.3.0

- Renamed to **Remote for Claude Code** (an unofficial community extension). The extension id and all `claudeSoundNotifier.*` settings are unchanged, so existing installs update in place.

- Remote (preview): pair your phone with a QR code (**Claude Remote: Pair Phone**) and follow your Claude Code sessions live through a self-hosted, end-to-end encrypted relay.
- Approval-needed / finished / idle events are also sent to paired phones.
- Remote approvals: answer Claude's permission requests (**Allow** / **Deny**) from the phone. The `PermissionRequest` hook timeout is raised to 600 s, and existing installs are updated automatically.
- Send messages from the phone: continue a session or start a new one. These sessions run through the Claude Agent SDK, which is downloaded from npm on first use (pinned version, verified by hash) rather than bundled, and use the Claude Code binary already installed. Their permission requests go to the phone.
- Push notifications through the relay (Web Push, end-to-end encrypted), sent while you're away from VS Code.
- The extension is now bundled with esbuild.

## 0.2.0

- New `claudeSoundNotifier.repeat` setting to play each sound several times per event.
- Uninstalling the extension now removes its hooks from `~/.claude/settings.json` and deletes its data folder.
- Added an extension icon.
- Removed the unrelated "Notebooks" Marketplace category.

## 0.1.0

- Initial release: sounds for approval prompts, finished responses and idle prompts, a workspace-aware event router, a status bar mute toggle, and hook install/uninstall commands.
