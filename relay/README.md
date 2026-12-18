# Claude Remote relay

A small Node server that connects VS Code to your phone. It:

- forwards messages between the computer and the phone, which are **end-to-end encrypted**, so the relay can't read them;
- serves the phone app, so the relay URL is the only address anyone needs;
- sends Web Push notifications, signed with its own VAPID keys. Their content is encrypted for the phone, and the relay only delivers to real push services (Google, Apple, Mozilla, Microsoft).

Its only state is its VAPID key pair, generated on first start in `DATA_DIR`. Keep it: if it changes, phones must re-enable notifications. Rooms exist only while someone is connected.

## Run with Docker and automatic HTTPS

Phones only run the app over HTTPS. The compose file puts [Caddy](https://caddyserver.com) in front, which gets a Let's Encrypt certificate on its own:

```bash
# DNS for relay.example.com points at this server; ports 80 and 443 are open
cd relay
DOMAIN=relay.example.com docker compose up -d
```

Then in VS Code set `claudeSoundNotifier.remote.relayUrl` to `https://relay.example.com` and run **Claude Remote: Pair Phone**.

## Run the published image

```bash
docker run -d --name claude-remote-relay -p 8787:8787 -v claude_relay_data:/data \
  -e VAPID_SUBJECT=mailto:you@example.com ghcr.io/miguel-silva-alves/claude-remote-relay:latest
```

Put it behind an HTTPS reverse proxy, as in the compose file above.

## Run without Docker

```bash
npm install
PORT=8787 npm start -w relay
```

Put it behind any HTTPS reverse proxy that supports WebSockets (path `/ws`).

## Settings

| Variable | Default | |
| --- | --- | --- |
| `PORT` | `8787` | |
| `HOST` | `0.0.0.0` | |
| `RELAY_TOKEN` | empty | If set, clients must present it. Set the same value in `claudeSoundNotifier.remote.relayToken`; it goes into the pairing QR code |
| `MAX_ROOMS` | `10000` | |
| `DATA_DIR` | `relay/data` (`/data` in Docker) | Where `vapid.json` is kept |
| `VAPID_SUBJECT` | `mailto:admin@example.com` | Contact URL or `mailto:` sent to push services. Apple rejects placeholder addresses, so set it to your own |
| `APP_DIR`, `PROTOCOL_DIR` | `../app`, `../protocol` | Where the phone app is served from |

`GET /healthz` returns `{ "ok": true, "rooms": n }`. `GET /push/key` returns the VAPID public key.
