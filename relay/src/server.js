// Claude Remote relay: a dumb, stateless message switch.
//
// Hosts (VS Code windows) and devices (phones) join a "room" and the relay forwards frames between them.
// Everything after pairing is end-to-end encrypted, so the relay never sees code, prompts or output.
// It also serves the phone app (../../app) and the shared protocol module, so one URL is all users need.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import webpush from 'web-push';
import { WebSocketServer } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
/** Optional: if set, clients must present it (it is embedded in the pairing QR code). */
const RELAY_TOKEN = process.env.RELAY_TOKEN || '';
const APP_DIR = path.resolve(process.env.APP_DIR || path.join(here, '../../app'));
const PROTOCOL_DIR = path.resolve(process.env.PROTOCOL_DIR || path.join(here, '../../protocol'));
/** Where the relay keeps its VAPID key pair (the only state it has). */
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(here, '../data'));
/** Contact for push services, required by the VAPID spec: an https: URL or a mailto: address. */
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@example.com';

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_PEERS_PER_ROOM = 32;
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 10_000);
const PING_INTERVAL_MS = 25_000;
const ROOM_RE = /^[A-Za-z0-9_-]{16,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

const MAX_PUSH_PAYLOAD = 3000;
const PUSH_RATE_PER_MINUTE = 60;
/** Only real push services: otherwise the relay could be used to POST to arbitrary URLs. */
const PUSH_HOST_RE =
  /^(fcm\.googleapis\.com|android\.googleapis\.com|web\.push\.apple\.com|[a-z0-9.-]+\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com)$/;

// ---------- Web Push (VAPID) ----------

function loadVapidKeys() {
  const file = path.join(DATA_DIR, 'vapid.json');
  try {
    const keys = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (keys.publicKey && keys.privateKey) return keys;
  } catch {
    // First run.
  }
  const keys = webpush.generateVAPIDKeys();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  console.log(`Generated VAPID keys in ${file}`);
  return keys;
}

const vapid = loadVapidKeys();
webpush.setVapidDetails(VAPID_SUBJECT, vapid.publicKey, vapid.privateKey);

function validSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') {
    return false;
  }
  try {
    const url = new URL(sub.endpoint);
    return url.protocol === 'https:' && PUSH_HOST_RE.test(url.hostname);
  } catch {
    return false;
  }
}

async function push(ws, frame) {
  const me = ws.peer;
  if (!me || me.role !== 'host') {
    send(ws, { t: 'error', message: 'only hosts can push' });
    return;
  }
  const now = Date.now();
  ws.pushTimes = (ws.pushTimes || []).filter((t) => now - t < 60_000);
  if (ws.pushTimes.length >= PUSH_RATE_PER_MINUTE) {
    send(ws, { t: 'error', message: 'push rate limit' });
    return;
  }
  ws.pushTimes.push(now);
  const { subscription, payload } = frame;
  if (!validSubscription(subscription) || typeof payload !== 'string' || payload.length > MAX_PUSH_PAYLOAD) {
    send(ws, { t: 'push_result', endpoint: String(subscription?.endpoint ?? ''), ok: false });
    return;
  }
  try {
    await webpush.sendNotification(
      { endpoint: subscription.endpoint, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } },
      payload,
      {
        TTL: Math.max(0, Math.min(Number(frame.ttl) || 300, 86_400)),
        urgency: frame.urgency === 'high' ? 'high' : 'normal',
        topic: typeof frame.topic === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(frame.topic) ? frame.topic : undefined,
      },
    );
    send(ws, { t: 'push_result', endpoint: subscription.endpoint, ok: true });
  } catch (err) {
    const gone = err?.statusCode === 404 || err?.statusCode === 410;
    send(ws, { t: 'push_result', endpoint: subscription.endpoint, ok: false, gone });
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// ---------- Static files ----------

function serveFile(res, root, relPath) {
  const filePath = path.resolve(root, '.' + path.posix.normalize('/' + relPath));
  if (!filePath.startsWith(root + path.sep) && filePath !== root) {
    res.writeHead(403).end();
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  if (url.pathname === '/push/key') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' }).end(
      JSON.stringify({ publicKey: vapid.publicKey }),
    );
    return;
  }
  if (url.pathname.startsWith('/protocol/')) {
    serveFile(res, PROTOCOL_DIR, url.pathname.slice('/protocol/'.length));
    return;
  }
  serveFile(res, APP_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
});

// ---------- Rooms ----------

/** room id -> Map<peer id, socket> */
const rooms = new Map();

function send(ws, frame) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(frame));
  }
}

function leave(ws) {
  const { room, id, role } = ws.peer || {};
  if (!room) return;
  const peers = rooms.get(room);
  if (peers?.get(id) === ws) {
    peers.delete(id);
    for (const other of peers.values()) send(other, { t: 'peer', id, role, online: false });
    if (peers.size === 0) rooms.delete(room);
  }
  ws.peer = undefined;
}

function join(ws, frame) {
  const { room, role, id, token } = frame;
  if (RELAY_TOKEN && token !== RELAY_TOKEN) {
    send(ws, { t: 'error', message: 'invalid relay token' });
    ws.close(4001, 'unauthorized');
    return;
  }
  if (!ROOM_RE.test(room || '') || !ID_RE.test(id || '') || (role !== 'host' && role !== 'device')) {
    send(ws, { t: 'error', message: 'invalid join' });
    return;
  }
  leave(ws);
  let peers = rooms.get(room);
  if (!peers) {
    if (rooms.size >= MAX_ROOMS) {
      send(ws, { t: 'error', message: 'relay is full' });
      ws.close(4003, 'full');
      return;
    }
    peers = new Map();
    rooms.set(room, peers);
  }
  const previous = peers.get(id);
  if (previous && previous !== ws) {
    // Same peer reconnecting: drop the stale socket quietly.
    previous.peer = undefined;
    previous.close(4000, 'replaced');
    peers.delete(id);
  }
  if (peers.size >= MAX_PEERS_PER_ROOM) {
    send(ws, { t: 'error', message: 'room is full' });
    return;
  }
  peers.set(id, ws);
  ws.peer = { room, id, role };
  send(ws, {
    t: 'joined',
    peers: [...peers.entries()].filter(([pid]) => pid !== id).map(([pid, p]) => ({ id: pid, role: p.peer.role })),
  });
  for (const [pid, other] of peers) {
    if (pid !== id) send(other, { t: 'peer', id, role, online: true });
  }
}

function forward(ws, frame) {
  const me = ws.peer;
  if (!me) {
    send(ws, { t: 'error', message: 'join first' });
    return;
  }
  const peers = rooms.get(me.room);
  if (!peers) return;
  const out = { t: 'msg', from: me.id, role: me.role, data: frame.data };
  if (frame.to) {
    const target = peers.get(frame.to);
    if (target) send(target, out);
    return;
  }
  // No explicit target: deliver to every peer of the other role.
  for (const [pid, other] of peers) {
    if (pid !== me.id && other.peer.role !== me.role) send(other, out);
  }
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_FRAME_BYTES });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (raw) => {
    let frame;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (frame?.t === 'join') join(ws, frame);
    else if (frame?.t === 'send') forward(ws, frame);
    else if (frame?.t === 'push') void push(ws, frame);
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

const pinger = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, PING_INTERVAL_MS);

server.listen(PORT, HOST, () => {
  console.log(`Claude Remote relay listening on http://${HOST}:${PORT} (app: ${APP_DIR})`);
  if (RELAY_TOKEN) console.log('Relay token required.');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    clearInterval(pinger);
    wss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
