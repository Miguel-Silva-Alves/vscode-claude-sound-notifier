// Claude Remote phone app. Plain ES modules, no build step: the relay serves this folder as-is.
import {
  decodePairingFragment,
  deriveSharedKey,
  exportPrivateKey,
  exportPublicKey,
  generateKeyPair,
  importPrivateKey,
  Opener,
  pairingProof,
  randomId,
  seal,
} from '/protocol/index.js';

const STORE_KEY = 'claudeRemote.v1';
const MAX_BACKOFF_MS = 30_000;

// ---------- Storage ----------

function loadStore() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || { hosts: [] };
  } catch {
    return { hosts: [] };
  }
}

const store = loadStore();
const saveStore = () => {
  localStorage.setItem(STORE_KEY, JSON.stringify(store));
  void mirrorKeysForServiceWorker();
};

/**
 * The service worker can't read localStorage, but it needs the keys to decrypt push notifications.
 * It gets a copy in IndexedDB (same origin, same device).
 */
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('claude-remote', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function mirrorKeysForServiceWorker() {
  if (!store.device || !('indexedDB' in window)) return;
  try {
    const db = await idb();
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(
      { device: store.device, hosts: store.hosts.filter((h) => h.paired).map((h) => ({ room: h.room, pk: h.pk, name: h.name })) },
      'keys',
    );
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Could not store keys for notifications', err);
  }
}

/** This phone's identity: an id and an ECDH key pair, created once. */
async function deviceIdentity() {
  if (!store.device) {
    const pair = await generateKeyPair();
    store.device = {
      id: randomId(12),
      pk: await exportPublicKey(pair.publicKey),
      jwk: await exportPrivateKey(pair.privateKey),
    };
    saveStore();
  }
  return { ...store.device, privateKey: await importPrivateKey(store.device.jwk) };
}

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  const android = /Android[^;]*;\s*([^;)]+)/.exec(ua);
  if (android) return android[1].trim();
  return 'Phone';
}

// ---------- State ----------

/** Set when the app is opened from a notification: open that session once it is listed. */
let pendingOpen = null;

/** room -> Connection */
const connections = new Map();
const ui = {
  /** { room, hostId, sessionId, title } when a session is open */
  session: null,
  entries: [],
};

// ---------- Connection to one computer (room) ----------

class Connection {
  constructor(host, device) {
    this.host = host;
    this.device = device;
    this.opener = new Opener();
    /** hostId -> { window, sessions } */
    this.windows = new Map();
    /** requestId -> { approval, hostId, sending } */
    this.approvals = new Map();
    this.status = 'connecting';
    this.backoff = 1000;
    this.pendingPair = null;
    this.keyPromise = deriveSharedKey(device.privateKey, host.pk, host.pk, device.pk);
  }

  connect() {
    clearTimeout(this.retryTimer);
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    this.setStatus('connecting');
    const ws = new WebSocket(this.host.relay);
    this.ws = ws;
    ws.onopen = () => {
      this.backoff = 1000;
      ws.send(JSON.stringify({ t: 'join', room: this.host.room, role: 'device', id: this.device.id, token: this.host.token }));
    };
    ws.onmessage = (ev) => {
      let frame;
      try {
        frame = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.onFrame(frame).catch((err) => console.warn(err));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.windows.clear();
      this.approvals.clear();
      renderApprovals();
      this.setStatus('offline');
      render();
      if (!this.closed) {
        this.retryTimer = setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
      }
    };
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.ws?.close();
  }

  setStatus(status) {
    this.status = status;
    renderConnDot();
  }

  async onFrame(frame) {
    if (frame.t === 'joined') {
      this.setStatus('online');
      if (this.pendingPair) {
        await this.sendPair();
      } else {
        await this.send({ type: 'hello' });
        await this.sendPushSubscription();
      }
      // If a session was open, ask for it again (we may have missed entries while offline).
      if (ui.session?.room === this.host.room) {
        await this.send({ type: 'subscribe', sessionId: ui.session.sessionId }, ui.session.hostId);
      }
    } else if (frame.t === 'peer' && frame.role === 'host') {
      if (frame.online) {
        await this.send({ type: 'hello' }, frame.id);
      } else {
        this.windows.delete(frame.id);
        render();
      }
    } else if (frame.t === 'msg' && frame.role === 'host' && frame.data?.type === 'sealed') {
      let body;
      try {
        body = await this.opener.open(await this.keyPromise, 'h2d', frame.data.sealed);
      } catch {
        return; // Not for us, tampered or replayed.
      }
      this.onMessage(frame.from, body);
    } else if (frame.t === 'error') {
      toast(`Relay: ${frame.message}`, 'error');
    }
  }

  onMessage(hostId, body) {
    switch (body.type) {
      case 'paired':
        if (!this.host.paired) {
          this.host.paired = true;
          this.host.name = body.hostName || this.host.name;
          saveStore();
          toast(`Paired with ${this.host.name}`, 'ok');
        }
        this.pendingPair = null;
        render();
        void this.sendPushSubscription();
        break;
      case 'state':
        this.windows.set(hostId, { window: body.window, sessions: body.sessions || [] });
        if (pendingOpen && pendingOpen.room === this.host.room) {
          const session = body.sessions?.find((s) => s.id === pendingOpen.sessionId);
          if (session) {
            pendingOpen = null;
            openSession(this, hostId, session);
            break;
          }
        }
        if (!ui.session) render();
        break;
      case 'entries':
        if (ui.session && ui.session.room === this.host.room && ui.session.sessionId === body.sessionId) {
          appendEntries(body.entries, body.replace);
        }
        break;
      case 'event':
        onClaudeEvent(this, hostId, body);
        break;
      case 'approval':
        if (!this.approvals.has(body.approval.requestId)) {
          this.approvals.set(body.approval.requestId, { approval: body.approval, hostId });
          if (navigator.vibrate) navigator.vibrate([120, 80, 120]);
          renderApprovals();
        }
        break;
      case 'approval_resolved': {
        const pending = this.approvals.get(body.requestId);
        if (!pending) break;
        this.approvals.delete(body.requestId);
        renderApprovals();
        if (body.by === 'computer') toast(`${pending.approval.toolName}: answered on the computer`);
        else if (body.by === 'timeout') toast(`${pending.approval.toolName}: request expired`);
        break;
      }
    }
  }

  async decide(requestId, behavior) {
    const pending = this.approvals.get(requestId);
    if (!pending || pending.sending) return;
    pending.sending = behavior;
    renderApprovals();
    await this.send({ type: 'decision', requestId, behavior }, pending.hostId);
    toast(behavior === 'allow' ? `Allowed ${pending.approval.toolName}` : `Denied ${pending.approval.toolName}`, behavior === 'allow' ? 'ok' : 'warn');
  }

  /** Pushes can only be signed by the relay that served this app (one VAPID key per subscription). */
  async sendPushSubscription() {
    const sameRelay = relayOrigin(this.host.relay) === location.origin;
    await this.send({ type: 'push_subscription', subscription: sameRelay ? store.push || null : null });
  }

  async sendPair() {
    const { secret } = this.pendingPair;
    const proof = await pairingProof(secret, this.device.id, this.device.pk);
    this.ws?.send(
      JSON.stringify({
        t: 'send',
        data: { type: 'pair', deviceId: this.device.id, pk: this.device.pk, name: deviceName(), proof },
      }),
    );
  }

  async send(body, to) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const sealed = await seal(await this.keyPromise, 'd2h', body);
    this.ws.send(JSON.stringify({ t: 'send', to, data: { type: 'sealed', deviceId: this.device.id, sealed } }));
  }
}

// ---------- Pairing ----------

async function handlePairingLink() {
  const info = decodePairingFragment(location.hash);
  if (!info) return;
  // Remove the one-time secret from the address bar and history right away.
  history.replaceState(null, '', location.pathname);
  if (!info.relay || !info.room || !info.pk || !info.s) {
    toast('This pairing code is invalid.', 'error');
    return;
  }
  const device = await deviceIdentity();
  const host = { room: info.room, relay: info.relay, token: info.token, pk: info.pk, name: info.name || 'Computer', paired: false };
  store.hosts = store.hosts.filter((h) => h.room !== host.room);
  store.hosts.push(host);
  saveStore();
  connections.get(host.room)?.close();
  const conn = new Connection(host, device);
  conn.pendingPair = { secret: info.s };
  connections.set(host.room, conn);
  conn.connect();
  toast('Pairing…');
  setTimeout(() => {
    if (!host.paired && connections.get(host.room) === conn) {
      toast('Pairing failed. The QR code may have expired or been used already: generate a new one in VS Code.', 'error');
      forgetHost(host.room);
    }
  }, 20_000);
}

function forgetHost(room) {
  connections.get(room)?.close();
  connections.delete(room);
  store.hosts = store.hosts.filter((h) => h.room !== room);
  saveStore();
  render();
}

// ---------- Events from Claude ----------

const EVENT_TEXT = {
  permission: 'needs your approval',
  done: 'finished',
  idle: 'is waiting for you',
};

function onClaudeEvent(conn, hostId, ev) {
  const what = `Claude ${EVENT_TEXT[ev.kind] || ev.kind}`;
  const detail = [ev.project, ev.toolName].filter(Boolean).join(' · ');
  toast(`${what}${detail ? ` — ${detail}` : ''}`, ev.kind === 'permission' ? 'warn' : 'ok', () => {
    const session = conn.windows.get(hostId)?.sessions.find((s) => s.id === ev.sessionId);
    if (session) openSession(conn, hostId, session);
  });
  if (navigator.vibrate) navigator.vibrate(ev.kind === 'permission' ? [120, 80, 120] : 80);
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    navigator.serviceWorker?.ready.then((reg) => reg.showNotification(what, { body: detail, tag: ev.sessionId || ev.kind, icon: '/icon-192.png' }));
  }
}

// ---------- Push notifications ----------

function relayOrigin(wsUrl) {
  try {
    const u = new URL(wsUrl);
    return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
  } catch {
    return '';
  }
}

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function urlBase64ToBytes(b64) {
  const s = b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4);
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function enableNotifications() {
  if (!pushSupported()) {
    const ios = /iPhone|iPad/.test(navigator.userAgent);
    toast(ios ? 'On iPhone, first use Share → Add to Home Screen, then open the app from there.' : 'This browser does not support notifications.', 'warn');
    return;
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    toast('Notifications were not allowed.', 'warn');
    render();
    return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await (await fetch('/push/key')).json();
    let sub = await reg.pushManager.getSubscription();
    if (sub && store.pushKey && store.pushKey !== publicKey) {
      await sub.unsubscribe();
      sub = null;
    }
    sub = sub || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(publicKey) }));
    const json = sub.toJSON();
    store.push = { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } };
    store.pushKey = publicKey;
    saveStore();
    for (const c of connections.values()) await c.sendPushSubscription();
    toast('Notifications enabled', 'ok');
  } catch (err) {
    toast(`Could not enable notifications: ${err.message}`, 'error');
  }
  render();
}

// ---------- Approvals ----------

function renderApprovals() {
  const box = $('approvals');
  const items = [];
  for (const conn of connections.values()) {
    for (const [requestId, p] of conn.approvals) items.push({ conn, requestId, ...p });
  }
  items.sort((a, b) => a.approval.expiresAt - b.approval.expiresAt);
  box.innerHTML = items
    .map(
      ({ conn, requestId, approval, sending }) => `
    <section class="approval" data-room="${esc(conn.host.room)}" data-id="${esc(requestId)}">
      <div class="a-head"><b>Claude wants to use ${esc(approval.toolName)}</b><span class="muted" data-expires="${approval.expiresAt}"></span></div>
      <div class="muted small">${esc(conn.host.name)} · ${esc(approval.project)}</div>
      <pre>${esc(approval.input)}</pre>
      <div class="a-actions">
        <button class="deny" ${sending ? 'disabled' : ''}>${sending === 'deny' ? 'Denying…' : 'Deny'}</button>
        <button class="allow" ${sending ? 'disabled' : ''}>${sending === 'allow' ? 'Allowing…' : 'Allow'}</button>
      </div>
    </section>`,
    )
    .join('');
  box.querySelectorAll('.approval').forEach((el) => {
    const conn = connections.get(el.dataset.room);
    el.querySelector('.allow').addEventListener('click', () => conn?.decide(el.dataset.id, 'allow'));
    el.querySelector('.deny').addEventListener('click', () => conn?.decide(el.dataset.id, 'deny'));
  });
  tickApprovals();
}

function tickApprovals() {
  document.querySelectorAll('[data-expires]').forEach((el) => {
    const s = Math.max(0, Math.round((Number(el.dataset.expires) - Date.now()) / 1000));
    el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  });
}
setInterval(tickApprovals, 1000);

// ---------- Rendering ----------

const $ = (id) => document.getElementById(id);

function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86400)} d`;
}

/** Just enough markdown for Claude's answers: code blocks, inline code, bold. */
function md(text) {
  const parts = String(text).split(/```[^\n]*\n?/);
  return parts
    .map((part, i) =>
      i % 2 === 1
        ? `<pre>${esc(part.replace(/\n$/, ''))}</pre>`
        : esc(part)
            .replace(/`([^`\n]+)`/g, '<code>$1</code>')
            .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>'),
    )
    .join('');
}

function renderConnDot() {
  const all = [...connections.values()];
  const dot = $('conn');
  const state = all.length === 0 ? 'none' : all.every((c) => c.status === 'online') ? 'online' : all.some((c) => c.status === 'online') ? 'partial' : 'offline';
  dot.className = `dot ${state}`;
  dot.title = state;
}

function render() {
  renderConnDot();
  if (ui.session) return; // The session view updates incrementally.
  $('back').hidden = true;
  $('title').textContent = 'Claude Remote';
  const view = $('view');

  if (store.hosts.length === 0) {
    view.innerHTML = `
      <section class="empty">
        <img src="/icon.svg" alt="" width="72" height="72">
        <h2>No computer paired yet</h2>
        <p>In VS Code, run <b>Claude Remote: Pair Phone</b> and scan the QR code with this phone's camera.</p>
      </section>`;
    return;
  }

  const blocks = store.hosts.map((host) => {
    const conn = connections.get(host.room);
    const sessions = [];
    for (const [hostId, w] of conn?.windows ?? []) {
      for (const s of w.sessions) sessions.push({ ...s, hostId, window: w.window });
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const status = !host.paired ? 'pairing…' : conn?.status === 'online' ? (conn.windows.size ? `${conn.windows.size} window(s) open` : 'VS Code is closed') : 'offline';
    const items = sessions.length
      ? sessions
          .map(
            (s) => `
          <li><button class="session" data-room="${esc(host.room)}" data-host="${esc(s.hostId)}" data-id="${esc(s.id)}">
            <span class="s-title">${esc(s.title)}</span>
            <span class="s-meta">${esc(s.project)} · ${ago(s.updatedAt)}</span>
          </button></li>`,
          )
          .join('')
      : `<li class="muted pad">No recent sessions.</li>`;
    return `
      <section class="host">
        <div class="host-head">
          <div><h2>${esc(host.name)}</h2><span class="muted">${esc(status)}</span></div>
          <button class="link forget" data-room="${esc(host.room)}">Forget</button>
        </div>
        <ul class="sessions">${items}</ul>
      </section>`;
  });

  const canNotify = !store.push || !('Notification' in window) || Notification.permission !== 'granted';
  view.innerHTML =
    blocks.join('') +
    (canNotify ? `<button id="enable-notif" class="wide">Enable notifications</button>` : '') +
    `<p class="muted center small">End-to-end encrypted. Scan another QR code to add a computer.</p>`;

  view.querySelectorAll('.session').forEach((btn) =>
    btn.addEventListener('click', () => {
      const conn = connections.get(btn.dataset.room);
      const session = conn?.windows.get(btn.dataset.host)?.sessions.find((s) => s.id === btn.dataset.id);
      if (conn && session) openSession(conn, btn.dataset.host, session);
    }),
  );
  view.querySelectorAll('.forget').forEach((btn) =>
    btn.addEventListener('click', () => {
      if (confirm('Forget this computer? You will need to scan a new QR code.')) forgetHost(btn.dataset.room);
    }),
  );
  $('enable-notif')?.addEventListener('click', () => enableNotifications());
}

function openSession(conn, hostId, session) {
  ui.session = { room: conn.host.room, hostId, sessionId: session.id, title: session.title };
  ui.entries = [];
  $('back').hidden = false;
  $('title').textContent = session.title;
  $('view').innerHTML = `<div id="entries" class="entries"><p class="muted center">Loading…</p></div>`;
  conn.send({ type: 'subscribe', sessionId: session.id }, hostId);
  history.pushState({ session: true }, '');
}

function closeSessionSilently() {
  connections.get(ui.session.room)?.send({ type: 'unsubscribe' }, ui.session.hostId);
  ui.session = null;
}

function closeSession() {
  if (!ui.session) return;
  connections.get(ui.session.room)?.send({ type: 'unsubscribe' }, ui.session.hostId);
  ui.session = null;
  ui.entries = [];
  render();
}

function entryHtml(e) {
  switch (e.kind) {
    case 'user':
      return `<div class="msg user">${esc(e.text)}</div>`;
    case 'assistant':
      return `<div class="msg assistant">${md(e.text)}</div>`;
    case 'tool_use': {
      const first = e.text.split('\n')[0].slice(0, 80);
      return `<details class="tool"><summary><b>${esc(e.toolName)}</b> <span>${esc(first)}</span></summary><pre>${esc(e.text)}</pre></details>`;
    }
    case 'tool_result':
      return `<details class="tool result${e.isError ? ' error' : ''}"><summary>${e.isError ? 'Error' : 'Result'}</summary><pre>${esc(e.text || '(empty)')}</pre></details>`;
    default:
      return '';
  }
}

function appendEntries(entries, replace) {
  const box = $('entries');
  if (!box) return;
  const nearBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 120;
  if (replace) {
    ui.entries = [];
    box.innerHTML = '';
  }
  const known = new Set(ui.entries.map((e) => e.id));
  const fresh = entries.filter((e) => !known.has(e.id));
  ui.entries.push(...fresh);
  box.insertAdjacentHTML('beforeend', fresh.map(entryHtml).join(''));
  if (ui.entries.length === 0) {
    box.innerHTML = `<p class="muted center">Nothing here yet.</p>`;
  }
  if (replace || nearBottom) window.scrollTo(0, document.body.scrollHeight);
}

function toast(text, kind = 'info', onClick) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  if (onClick) {
    el.classList.add('clickable');
    el.addEventListener('click', () => {
      el.remove();
      onClick();
    });
  }
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'warn' ? 10_000 : 4_000);
}

// ---------- Boot ----------

$('back').addEventListener('click', () => history.back());
window.addEventListener('popstate', () => closeSession());

// Mobile browsers drop sockets in the background: reconnect when the app comes back.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) for (const c of connections.values()) c.connect();
});
setInterval(() => !ui.session && render(), 30_000);

async function main() {
  if (!globalThis.crypto?.subtle) {
    $('view').innerHTML = `<section class="empty"><h2>HTTPS required</h2><p>This app needs a secure (https://) connection to encrypt your data. Ask whoever runs this relay to enable HTTPS.</p></section>`;
    return;
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  const device = await deviceIdentity();
  for (const host of store.hosts) {
    if (!host.paired) continue; // Unfinished pairings are dropped; scan again.
    const conn = new Connection(host, device);
    connections.set(host.room, conn);
    conn.connect();
  }
  store.hosts = store.hosts.filter((h) => h.paired);
  saveStore();
  await handlePairingLink();
  const params = new URLSearchParams(location.search);
  if (params.get('room') && params.get('session')) {
    pendingOpen = { room: params.get('room'), sessionId: params.get('session') };
    history.replaceState(null, '', location.pathname);
  }
  navigator.serviceWorker?.addEventListener('message', (ev) => {
    if (ev.data?.type === 'open' && ev.data.room && ev.data.sessionId) {
      pendingOpen = { room: ev.data.room, sessionId: ev.data.sessionId };
      for (const c of connections.values()) c.connect();
      for (const c of connections.values()) {
        for (const [hostId, w] of c.windows) {
          const session = c.host.room === pendingOpen.room && w.sessions.find((s) => s.id === pendingOpen.sessionId);
          if (session) {
            pendingOpen = null;
            if (ui.session) closeSessionSilently();
            openSession(c, hostId, session);
            return;
          }
        }
      }
    }
  });
  void mirrorKeysForServiceWorker();
  render();
}

main().catch((err) => {
  $('view').innerHTML = `<section class="empty"><h2>Something went wrong</h2><p>${esc(err.message)}</p></section>`;
});
