# Remote for Claude Code

Monorepo for [Remote for Claude Code](https://marketplace.visualstudio.com/items?itemName=masdeveloper.vscode-claude-sound-notifier), a VS Code extension to follow, approve and drive Claude Code from your phone, plus sound notifications. Unofficial community project, not made or endorsed by Anthropic.

| Folder | What it is |
| --- | --- |
| [`extension/`](extension) | The VS Code extension: sounds, hooks, and the remote client (pairing QR code, session streaming) |
| [`relay/`](relay) | Self-hostable WebSocket relay. Forwards encrypted messages and serves the phone app |
| [`app/`](app) | The phone app: a PWA in plain JavaScript, no build step |
| [`protocol/`](protocol) | Crypto and message types shared by the extension and the app |

## How remote works

```mermaid
flowchart LR
    T[(~/.claude/projects/*.jsonl<br/>session transcripts)] -- tail --> E[VS Code extension]
    H[Claude hooks] -- events --> E
    E -- "wss, E2E encrypted" --> R[Relay<br/>self-hosted]
    R -- "wss, E2E encrypted" --> P[Phone app<br/>PWA served by the relay]
```

1. **Pairing**: `Claude Remote: Pair Phone` shows a QR code. It holds the relay URL, a room id, the computer's public key and a one-time secret, all in the URL fragment, which the browser never sends to a server.
2. **Keys**: the phone creates its own P-256 key pair and proves it scanned the QR with an HMAC of its key using the one-time secret. Both sides derive an AES-256-GCM key (ECDH + HKDF). Messages carry a timestamp and nonce, so replays are rejected.
3. **Relay**: it only sees room ids and ciphertext. It can't read prompts, code or output, and it can't forge messages.
4. **Sessions**: the extension reads Claude Code's transcripts, so it works with the VS Code panel and the CLI alike, and streams new entries to the phone.
5. **Approvals**: the `PermissionRequest` hook writes the request and waits for an answer file. The extension sends the request to the phone and writes the phone's **Allow**/**Deny**. In the VS Code panel the normal dialog appears at the same time, and whichever answers first wins. If no window picks the request up within 2 s, or no phone is paired, the hook steps aside.
7. **Prompts from the phone**: the extension runs the session through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk), resuming it by id (or starting a new one in a workspace folder). The SDK is not shipped in the extension: on first use it is downloaded from the npm registry, pinned to the version in [`extension/resources/agent-sdk.json`](extension/resources/agent-sdk.json) and checked against its sha512 hash (`npm run compile` regenerates that file from the lockfile). It runs the Claude Code binary already on the computer (the one in the Claude Code VS Code extension, or the `claude` CLI), because the SDK's own binary is ~300 MB per platform. Turns are written to the same transcript, and permission requests go to the phone through `canUseTool`.
6. **Push**: each relay generates its own VAPID keys, so no Firebase or OneSignal account is needed. The extension seals the notification text with the phone's key, and the app's service worker decrypts it, so the relay and the push service only carry ciphertext.

## Development

```bash
npm install
npm run build                      # typecheck + bundle the extension
PORT=8787 npm run relay            # relay + app on http://localhost:8787
```

Press **F5** to launch the extension. Phones require **HTTPS** for the app's encryption, so to test on a real phone, expose the relay with a tunnel (`cloudflared tunnel --url http://localhost:8787`, `ngrok http 8787`…) and use the https URL as `claudeSoundNotifier.remote.relayUrl`.

## Releasing

Publishing is automated by [`.github/workflows/release.yml`](.github/workflows/release.yml). Bump `version` in `extension/package.json`, move the changelog entries under a `## <version>` heading, commit, then:

```bash
git tag v0.3.0 && git push origin v0.3.0
```

The workflow checks that the tag matches the version, then:
- packages the `.vsix` and publishes it to the VS Code Marketplace (repository secret `VSCE_PAT`);
- publishes it to Open VSX if the `OVSX_PAT` secret is set;
- creates the GitHub release with the `.vsix` and that version's changelog;
- pushes the relay image to `ghcr.io/miguel-silva-alves/claude-remote-relay:<tag>` and `:latest`.

[`ci.yml`](.github/workflows/ci.yml) builds and packages every push and pull request.

## Roadmap

- [x] Phase 1: relay, QR pairing, E2E encryption, live session view
- [x] Phase 2: approve or deny permission requests from the phone, Web Push notifications
- [x] Phase 3: send prompts from the phone (sessions driven by the Claude Agent SDK)
