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
/**
 * No autocorrect, suggestions or auto-capitals in text fields: messages to Claude are often code,
 * paths and commands, and accepting a suggestion made typing on the phone awkward.
 */
const NO_SUGGEST = 'autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"';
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
  // Another window of this app (the installed app next to a browser tab) may have enabled
  // notifications since this one loaded: never write its subscription away.
  const saved = loadStore();
  if (!store.push && saved.push) {
    store.push = saved.push;
    store.pushKey = saved.pushKey;
  }
  localStorage.setItem(STORE_KEY, JSON.stringify(store));
  void mirrorKeysForServiceWorker();
};
// Keep this window in step with what the others save.
window.addEventListener('storage', (ev) => {
  if (ev.key !== STORE_KEY) return;
  const saved = loadStore();
  store.push = saved.push;
  store.pushKey = saved.pushKey;
});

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

async function deviceName() {
  // Chrome hides the model in the user agent ("Android 10; K"); ask for it explicitly.
  try {
    const hints = await navigator.userAgentData?.getHighEntropyValues?.(['model']);
    if (hints?.model) return hints.model;
  } catch {
    // Not available: fall back to the user agent.
  }
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  const android = /Android[^;]*;\s*([^;)]+)/.exec(ua);
  if (android && android[1].trim().length > 1) return android[1].trim();
  return /Android/.test(ua) ? 'Android phone' : 'Phone';
}

// ---------- State ----------

/** Set when the app is opened from a notification: open that session once it is listed. */
let pendingOpen = null;
/** clientId -> { text, isNew, folder, restore } for messages waiting for prompt_ack */
const pendingPrompts = new Map();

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
    this.suspended = false;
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
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.windows.clear();
      this.approvals.clear();
      renderApprovals();
      this.setStatus('offline');
      render();
      // 4000: this phone connected again from another window (say, a browser tab next to the
      // installed app). Retrying would knock that one off in turn, forever. Stay quiet until
      // this window is shown again: visibilitychange reconnects it then.
      if (ev.code === 4000) return;
      if (!this.closed && !this.suspended) {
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

  /**
   * Hangs up while the app is in the background. Android would freeze the socket anyway, and the
   * computer only sends push notifications to phones it sees offline: a frozen socket can look
   * online for up to a minute, and whatever is sent to it then is lost.
   */
  suspend() {
    this.suspended = true;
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
        this.windows.set(hostId, { window: body.window, sessions: body.sessions || [], folders: body.folders || [], canPrompt: !!body.canPrompt });
        if (pendingOpen && pendingOpen.room === this.host.room) {
          const session = body.sessions?.find((s) => s.id === pendingOpen.sessionId);
          if (session) {
            pendingOpen = null;
            openSession(this, hostId, session);
            break;
          }
        }
        if (!ui.session) {
          render();
        } else {
          // The title of a new session arrives once Claude has written to it.
          const open = ui.session.room === this.host.room && ui.session.hostId === hostId && body.sessions?.find((x) => x.id === ui.session.sessionId);
          if (open && open.title !== ui.session.title) {
            ui.session.title = open.title;
            $('title').textContent = open.title;
          }
          renderComposer();
        }
        break;
      case 'entries':
        if (ui.session && ui.session.room === this.host.room && ui.session.sessionId === body.sessionId) {
          appendEntries(body.entries, body.replace);
        }
        break;
      case 'event':
        onClaudeEvent(this, hostId, body);
        break;
      case 'prompt_ack': {
        const pending = pendingPrompts.get(body.clientId);
        if (!pending) break;
        pendingPrompts.delete(body.clientId);
        if (body.error) {
          toast(body.error, 'error');
          if (pending.restore) pending.restore();
          break;
        }
        if (pending.isNew && body.sessionId) {
          const session = this.windows.get(hostId)?.sessions.find((x) => x.id === body.sessionId) || {
            id: body.sessionId,
            title: pending.text.slice(0, 80),
            project: pending.folder.split(/[\\/]/).pop(),
            updatedAt: Date.now(),
            live: 'running',
          };
          openSession(this, hostId, session, true);
        }
        renderComposer();
        break;
      }
      case 'live': {
        const w = this.windows.get(hostId);
        const session = w?.sessions.find((x) => x.id === body.sessionId);
        if (session) session.live = body.state === 'closed' ? undefined : body.state;
        if (body.error) toast(`Claude: ${body.error}`, 'error');
        // "Finished" arrives as a separate event (with a push when the phone is away).
        if (ui.session?.sessionId === body.sessionId) renderComposer();
        else if (!ui.session) render();
        break;
      }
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

  async decide(requestId, behavior, answers) {
    const pending = this.approvals.get(requestId);
    if (!pending || pending.sending) return;
    pending.sending = behavior;
    renderApprovals();
    await this.send({ type: 'decision', requestId, behavior, answers }, pending.hostId);
    const what = pending.approval.questions ? 'question' : pending.approval.toolName;
    const verb = pending.approval.questions ? (behavior === 'allow' ? 'Answered' : 'Dismissed') : behavior === 'allow' ? 'Allowed' : 'Denied';
    toast(`${verb} ${what}`, behavior === 'allow' ? 'ok' : 'warn');
  }

  /** Pushes can only be signed by the relay that served this app (one VAPID key per subscription). */
  async sendPushSubscription() {
    const sameRelay = relayOrigin(this.host.relay) === location.origin;
    // Read it fresh: a window that loaded before notifications were enabled would otherwise tell the
    // computer there is no subscription, and the computer would delete it.
    const push = loadStore().push || store.push;
    await this.send({ type: 'push_subscription', subscription: sameRelay ? push || null : null });
  }

  async sendPair() {
    const { secret } = this.pendingPair;
    const proof = await pairingProof(secret, this.device.id, this.device.pk);
    this.ws?.send(
      JSON.stringify({
        t: 'send',
        data: { type: 'pair', deviceId: this.device.id, pk: this.device.pk, name: await deviceName(), proof },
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

/**
 * Cards are kept across renders: rebuilding one would close the keyboard while the user types an
 * answer, and lose the options they picked. A card is rebuilt only when its own state changes.
 */
function renderApprovals() {
  const box = $('approvals');
  const items = [];
  for (const conn of connections.values()) {
    for (const [requestId, p] of conn.approvals) items.push({ conn, requestId, ...p });
  }
  items.sort((a, b) => a.approval.expiresAt - b.approval.expiresAt);
  const existing = new Map([...box.children].map((el) => [`${el.dataset.room}/${el.dataset.id}`, el]));
  const wanted = items.map((item) => {
    const key = `${item.conn.host.room}/${item.requestId}`;
    let el = existing.get(key);
    if (!el || el.dataset.sending !== String(item.sending || '')) el = approvalCard(item);
    existing.delete(key);
    return el;
  });
  for (const el of existing.values()) el.remove();
  wanted.forEach((el, i) => {
    if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
  });
  tickApprovals();
}

function approvalCard({ conn, requestId, approval, sending }) {
  const el = document.createElement('section');
  el.className = 'approval';
  el.dataset.room = conn.host.room;
  el.dataset.id = requestId;
  el.dataset.sending = String(sending || '');
  const head = `
    <div class="a-head"><b>${approval.questions ? 'Claude has a question' : `Claude wants to use ${esc(approval.toolName)}`}</b><span class="muted" data-expires="${approval.expiresAt}"></span></div>
    <div class="muted small">${esc(conn.host.name)} · ${esc(approval.project)}</div>`;
  if (!approval.questions) {
    el.innerHTML = `${head}
      <pre>${esc(approval.input)}</pre>
      <div class="a-actions">
        <button class="deny" ${sending ? 'disabled' : ''}>${sending === 'deny' ? 'Denying…' : 'Deny'}</button>
        <button class="allow" ${sending ? 'disabled' : ''}>${sending === 'allow' ? 'Allowing…' : 'Allow'}</button>
      </div>`;
    el.querySelector('.allow').addEventListener('click', () => conn.decide(requestId, 'allow'));
    el.querySelector('.deny').addEventListener('click', () => conn.decide(requestId, 'deny'));
    return el;
  }
  // AskUserQuestion: one block per question, options as buttons, plus a free answer.
  const picked = conn.approvals.get(requestId).picked || (conn.approvals.get(requestId).picked = {});
  el.innerHTML = `${head}
    ${approval.questions
      .map(
        (q, qi) => `
      <div class="q" data-q="${qi}">
        ${q.header ? `<div class="q-chip">${esc(q.header)}</div>` : ''}
        <div class="q-text">${esc(q.question)}</div>
        <div class="muted small">${q.multiSelect ? 'Pick one or more' : 'Pick one'}</div>
        ${q.options
          .map(
            (o, oi) => `
          <button class="q-opt" data-opt="${oi}" ${sending ? 'disabled' : ''}>
            <b>${esc(o.label)}</b>${o.description ? `<span class="muted small">${esc(o.description)}</span>` : ''}
          </button>`,
          )
          .join('')}
        <textarea class="q-other" rows="1" ${NO_SUGGEST} placeholder="Or write your own answer…" ${sending ? 'disabled' : ''}></textarea>
      </div>`,
      )
      .join('')}
    <div class="a-actions">
      <button class="deny" ${sending ? 'disabled' : ''}>${sending === 'deny' ? 'Dismissing…' : 'Dismiss'}</button>
      <button class="allow" ${sending ? 'disabled' : ''}>${sending === 'allow' ? 'Sending…' : 'Send answer'}</button>
    </div>`;
  const send = el.querySelector('.allow');
  const answers = () => {
    const out = {};
    approval.questions.forEach((q, qi) => {
      const p = picked[qi] || { options: [], other: '' };
      const labels = p.options.map((oi) => q.options[oi].label);
      if (p.other.trim()) labels.push(p.other.trim());
      if (labels.length) out[q.question] = labels.join(', ');
    });
    return out;
  };
  const sync = () => {
    el.querySelectorAll('.q').forEach((qel) => {
      const p = picked[qel.dataset.q] || { options: [] };
      qel.querySelectorAll('.q-opt').forEach((b) => b.classList.toggle('picked', p.options.includes(Number(b.dataset.opt))));
    });
    // Every question needs an answer before sending.
    if (!sending) send.disabled = Object.keys(answers()).length < approval.questions.length;
  };
  el.querySelectorAll('.q').forEach((qel) => {
    const qi = Number(qel.dataset.q);
    const q = approval.questions[qi];
    const p = picked[qi] || (picked[qi] = { options: [], other: '' });
    const other = qel.querySelector('.q-other');
    other.value = p.other;
    other.addEventListener('input', () => {
      p.other = other.value;
      autoGrow(other);
      // A single-choice answer is either an option or your own text, not both.
      if (!q.multiSelect && other.value.trim()) p.options = [];
      sync();
    });
    qel.querySelectorAll('.q-opt').forEach((b) =>
      b.addEventListener('click', () => {
        const oi = Number(b.dataset.opt);
        if (q.multiSelect) {
          p.options = p.options.includes(oi) ? p.options.filter((x) => x !== oi) : [...p.options, oi];
        } else {
          p.options = p.options[0] === oi ? [] : [oi];
          if (p.options.length) other.value = p.other = '';
        }
        sync();
      }),
    );
  });
  send.addEventListener('click', () => conn.decide(requestId, 'allow', answers()));
  el.querySelector('.deny').addEventListener('click', () => conn.decide(requestId, 'deny'));
  sync();
  return el;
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
  if (ui.session || ui.newSession) return; // Those views update themselves.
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
    const promptable = [...(conn?.windows ?? [])].filter(([, w]) => w.canPrompt && w.folders.length);
    const newButtons = promptable
      .map(
        ([hostId, w]) =>
          `<button class="link new-session" data-room="${esc(host.room)}" data-host="${esc(hostId)}">+ New session${promptable.length > 1 ? ` (${esc(w.window.split(' · ').pop())})` : ''}</button>`,
      )
      .join('');
    const status = !host.paired ? 'pairing…' : conn?.status === 'online' ? (conn.windows.size ? `${conn.windows.size} window(s) open` : 'VS Code is closed') : 'offline';
    const items = sessions.length
      ? sessions
          .map(
            (s) => `
          <li><button class="session" data-room="${esc(host.room)}" data-host="${esc(s.hostId)}" data-id="${esc(s.id)}">
            <span class="s-title">${esc(s.title)}</span>
            <span class="s-meta">${s.live && s.live !== 'idle' ? '<span class="live-dot"></span>' : ''}${esc(s.project)} · ${ago(s.updatedAt)}${s.live ? ` · ${esc(LIVE_TEXT[s.live] || s.live)}` : ''}</span>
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
        ${newButtons ? `<div class="new-row">${newButtons}</div>` : ''}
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
  view.querySelectorAll('.new-session').forEach((btn) =>
    btn.addEventListener('click', () => openNewSession(connections.get(btn.dataset.room), btn.dataset.host)),
  );
}

const LIVE_TEXT = {
  starting: 'starting…',
  running: 'working…',
  requires_action: 'waiting for approval',
  idle: 'ready',
};

function currentSession() {
  if (!ui.session) return null;
  return connections.get(ui.session.room)?.windows.get(ui.session.hostId)?.sessions.find((s) => s.id === ui.session.sessionId) || null;
}

function openSession(conn, hostId, session, replaceHistory = false) {
  ui.newSession = false;
  ui.session = { room: conn.host.room, hostId, sessionId: session.id, title: session.title };
  ui.entries = [];
  $('back').hidden = false;
  $('title').textContent = session.title;
  $('view').innerHTML = `<div id="entries" class="entries"><p class="muted center">Loading…</p></div><div id="composer"></div>`;
  conn.send({ type: 'subscribe', sessionId: session.id }, hostId);
  if (replaceHistory && history.state?.session) history.replaceState({ session: true }, '');
  else history.pushState({ session: true }, '');
  renderComposer();
}

/**
 * The message box under a session. It is built once per session and then only updated: replacing
 * the textarea (as every session-list update did) closes the phone's keyboard and drops a word that
 * autocorrect is still composing.
 */
function renderComposer() {
  const box = $('composer');
  if (!box || !ui.session) return;
  const conn = connections.get(ui.session.room);
  const w = conn?.windows.get(ui.session.hostId);
  if (!w?.canPrompt) {
    // Keep a half-written message: this also happens for a moment while reconnecting.
    if (!box.querySelector('textarea')) box.innerHTML = w ? `<p class="muted small center">Sending messages is turned off on this computer.</p>` : '';
    return;
  }
  if (!box.querySelector('textarea')) {
    box.innerHTML = `
      <div class="c-status muted small"></div>
      <div class="c-row">
        <textarea rows="1" ${NO_SUGGEST}></textarea>
        <button class="stop" title="Stop" hidden>■</button>
        <button class="send"></button>
      </div>`;
    const ta = box.querySelector('textarea');
    ta.addEventListener('input', () => autoGrow(ta));
    box.querySelector('.send').addEventListener('click', () => sendPrompt(ta));
    box.querySelector('.stop').addEventListener('click', () => {
      const c = connections.get(ui.session.room);
      c?.send({ type: 'interrupt', sessionId: ui.session.sessionId }, ui.session.hostId);
      toast('Stopping…');
    });
  }
  const session = currentSession();
  const live = session?.live;
  const busy = live === 'running' || live === 'starting' || live === 'requires_action';
  const sending = [...pendingPrompts.values()].some((p) => p.sessionId === ui.session.sessionId);
  const status = live
    ? `<span class="live-dot ${busy ? '' : 'idle'}"></span>Claude ${esc(LIVE_TEXT[live] || live)}`
    : 'Continue this session from your phone';
  const statusEl = box.querySelector('.c-status');
  if (statusEl.innerHTML !== status) statusEl.innerHTML = status;
  const ta = box.querySelector('textarea');
  const placeholder = busy ? 'Queue a message…' : 'Message Claude…';
  if (ta.placeholder !== placeholder) ta.placeholder = placeholder;
  box.querySelector('.stop').hidden = !busy;
  const send = box.querySelector('.send');
  send.disabled = sending;
  send.textContent = sending ? '…' : '↑';
}

function autoGrow(ta) {
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
}

function sendPrompt(ta) {
  const text = ta.value.trim();
  if (!text || !ui.session) return;
  const conn = connections.get(ui.session.room);
  const session = currentSession();
  // A session someone is typing in on the computer would fork if we continue it here too.
  if (!session?.live && session && Date.now() - session.updatedAt < 120_000) {
    const ok = confirm(
      'This session was active on the computer in the last couple of minutes. If it is still open in the VS Code panel, continuing it here will split the conversation. Send anyway?',
    );
    if (!ok) return;
  }
  const clientId = Math.random().toString(36).slice(2);
  pendingPrompts.set(clientId, { text, isNew: false, sessionId: ui.session.sessionId, restore: () => (ta.value = text) });
  ta.value = '';
  autoGrow(ta);
  conn.send({ type: 'prompt', clientId, text, sessionId: ui.session.sessionId }, ui.session.hostId);
  renderComposer();
  window.scrollTo(0, document.body.scrollHeight);
}

function openNewSession(conn, hostId) {
  const w = conn?.windows.get(hostId);
  if (!w) return;
  ui.session = null;
  ui.newSession = true;
  $('back').hidden = false;
  $('title').textContent = 'New session';
  history.pushState({ session: true, newSession: true }, '');
  const options = w.folders.map((f) => `<option value="${esc(f)}">${esc(f.split(/[\\/]/).pop())}</option>`).join('');
  $('view').innerHTML = `
    <section class="new-session-view">
      <label class="muted small">Folder</label>
      <select id="ns-folder">${options}</select>
      <label class="muted small">What should Claude do?</label>
      <textarea id="ns-text" rows="5" ${NO_SUGGEST} placeholder="Describe the task…"></textarea>
      <button id="ns-go" class="wide">Start</button>
      <p class="muted small">Runs Claude Code on ${esc(w.window)}. You approve each sensitive action here.</p>
    </section>`;
  $('ns-go').addEventListener('click', () => {
    const text = $('ns-text').value.trim();
    if (!text) return;
    const folder = $('ns-folder').value;
    const clientId = Math.random().toString(36).slice(2);
    pendingPrompts.set(clientId, { text, isNew: true, folder, restore: () => ($('ns-go') && ($('ns-go').disabled = false)) });
    $('ns-go').disabled = true;
    $('ns-go').textContent = 'Starting…';
    conn.send({ type: 'prompt', clientId, text, cwd: folder }, hostId);
  });
}

function closeSessionSilently() {
  connections.get(ui.session.room)?.send({ type: 'unsubscribe' }, ui.session.hostId);
  ui.session = null;
}

function closeSession() {
  if (!ui.session) {
    ui.newSession = false;
    render();
    return;
  }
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
// While hidden, hang up (see Connection.suspend) so the computer pushes instead.
let suspendTimer;
document.addEventListener('visibilitychange', () => {
  clearTimeout(suspendTimer);
  if (!document.hidden) {
    for (const c of connections.values()) c.connect();
  } else {
    // A short grace period: switching apps for a second should not drop the session view.
    suspendTimer = setTimeout(() => {
      if (document.hidden) for (const c of connections.values()) c.suspend();
    }, 3000);
  }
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
