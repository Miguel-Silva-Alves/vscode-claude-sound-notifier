# Changelog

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
