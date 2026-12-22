import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import WebSocket from 'ws';
import {
  deriveSharedKey,
  encodePairingLink,
  Opener,
  PROTOCOL_VERSION,
  randomId,
  seal,
  verifyPairingProof,
} from '../../../protocol/index';
import type {
  Approval,
  DeviceMessage,
  HostMessage,
  LiveState,
  PushBody,
  PushEnvelope,
  RelayFrame,
  RemoteEntry,
  WebPushSubscription,
  WireData,
} from '../../../protocol/index';
import { RESPONSES_DIR } from '../paths';
import { addDevice, HostIdentity, loadIdentity, PairedDevice, readDevices, setDevicePush } from './identity';
import { SessionCatalog, TranscriptTail } from './sessions';

const PAIRING_TTL_MS = 5 * 60_000;
const TAIL_POLL_MS = 1_000;
const STATE_POLL_MS = 5_000;
const ENTRY_CHUNK = 100;
const MAX_BACKOFF_MS = 30_000;
const APPROVAL_CHECK_MS = 1_000;
/** Web Push payloads are limited to about 4 KB; the relay accepts 3000 characters. */
const MAX_PUSH_PAYLOAD = 3000;

export type HostEvent = Extract<HostMessage, { type: 'event' }>;

/** The phone's answer. `updatedInput` carries the answers to a question (AskUserQuestion). */
export interface PhoneDecision {
  behavior: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
}

interface PendingApproval {
  approval: Approval;
  /** The tool's raw input: answers to questions are merged into it. */
  toolInput?: Record<string, unknown>;
  /** Set for requests from the PermissionRequest hook. */
  hookPid?: number;
  /** Set for requests from a phone-driven session (Agent SDK canUseTool). */
  resolve?: (decision: PhoneDecision | undefined) => void;
}

const MAX_ANSWER_CHARS = 2_000;

/** Builds the tool input that answers `questions`, or undefined if the phone's answers do not fit them. */
function answeredInput(
  approval: Approval,
  toolInput: Record<string, unknown> | undefined,
  answers: unknown,
): Record<string, unknown> | undefined {
  if (!approval.questions || !toolInput || !answers || typeof answers !== 'object') {
    return undefined;
  }
  const clean: Record<string, string> = {};
  for (const q of approval.questions) {
    const value = (answers as Record<string, unknown>)[q.question];
    if (typeof value === 'string' && value.trim()) {
      clean[q.question] = value.trim().slice(0, MAX_ANSWER_CHARS);
    }
  }
  return Object.keys(clean).length > 0 ? { ...toolInput, answers: clean } : undefined;
}

/** What the client needs to drive sessions from the phone (see AgentSessions). */
export interface PromptHandler {
  prompt(text: string, target: { sessionId?: string; cwd: string }): Promise<string>;
  interrupt(sessionId: string): Promise<void>;
  stateOf(sessionId: string): LiveState | undefined;
}

const MAX_PROMPT_CHARS = 20_000;

export interface HookResponse {
  behavior: 'allow' | 'deny' | 'pass';
  message?: string;
  updatedInput?: Record<string, unknown>;
}

/** Answers a waiting PermissionRequest hook. 'pass' lets Claude Code ask as usual. */
export function writeHookResponse(requestId: string, response: HookResponse): void {
  fs.mkdirSync(RESPONSES_DIR, { recursive: true });
  const file = path.join(RESPONSES_DIR, `${requestId}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(response));
  fs.renameSync(`${file}.tmp`, file);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export type RemoteStatus = 'connecting' | 'online' | 'offline';

export interface RemoteClientOptions {
  /** http(s) URL of the relay; it also serves the phone app. */
  relayUrl: string;
  token?: string;
  /** Name shown on the phone for this computer/window. */
  windowName: string;
  /** Workspace folders whose sessions are shared, or undefined for all sessions on the machine. */
  roots: () => string[] | undefined;
  /** Workspace folders where the phone may start a new session. */
  folders: () => string[];
  /** Present when sending prompts from the phone is allowed. */
  prompts?: () => PromptHandler | undefined;
  log: (message: string) => void;
}

interface Subscription {
  sessionId: string;
  tail: TranscriptTail;
}

export function relayWebSocketUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = url.pathname.replace(/\/+$/, '') + '/ws';
  return url.toString();
}

/**
 * One VS Code window's connection to the relay. Every window of the same machine joins the same room
 * with its own host id; phones see the sessions of all of them.
 */
export class RemoteClient extends EventEmitter {
  readonly hostId = randomId(9);
  private identity?: HostIdentity;
  private ws?: WebSocket;
  private disposed = false;
  private backoffMs = 1_000;
  private reconnectTimer?: NodeJS.Timeout;
  private tailTimer?: NodeJS.Timeout;
  private stateTimer?: NodeJS.Timeout;
  private readonly keys = new Map<string, Promise<CryptoKey>>();
  private readonly opener = new Opener();
  private readonly onlineDevices = new Set<string>();
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly catalog = new SessionCatalog();
  private lastStateJson = '';
  private pairing?: { secret: string; expires: number };
  private readonly approvals = new Map<string, PendingApproval>();
  private approvalTimer?: NodeJS.Timeout;
  status: RemoteStatus = 'offline';

  constructor(private readonly options: RemoteClientOptions) {
    super();
  }

  get deviceCount(): number {
    return this.identity?.devices.length ?? readDevices().length;
  }

  get onlineCount(): number {
    return this.onlineDevices.size;
  }

  async start(): Promise<void> {
    this.identity = await loadIdentity();
    this.connect();
    this.stateTimer = setInterval(() => this.broadcastStateIfChanged(), STATE_POLL_MS);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.tailTimer);
    clearInterval(this.stateTimer);
    clearInterval(this.approvalTimer);
    // Let waiting hooks fall back to the normal dialog right away.
    for (const [requestId, pending] of this.approvals) {
      if (pending.resolve) {
        pending.resolve(undefined);
      } else {
        this.writeResponse(requestId, { behavior: 'pass' });
      }
    }
    this.ws?.close();
    this.removeAllListeners();
  }

  /** Opens a pairing window and returns the link to put in the QR code. */
  startPairing(): { link: string; expires: number } {
    if (!this.identity) {
      throw new Error('Remote client not started');
    }
    const secret = randomId(16);
    const expires = Date.now() + PAIRING_TTL_MS;
    this.pairing = { secret, expires };
    const link = encodePairingLink(this.options.relayUrl, {
      v: PROTOCOL_VERSION,
      relay: relayWebSocketUrl(this.options.relayUrl),
      token: this.options.token || undefined,
      room: this.identity.room,
      pk: this.identity.publicKey,
      s: secret,
      name: this.options.windowName,
    });
    return { link, expires };
  }

  cancelPairing(): void {
    this.pairing = undefined;
  }

  /**
   * Forwards a Claude hook event (approval needed, finished…) to connected phones, and as a push
   * notification to the others when `push` is set (the user is away from VS Code).
   */
  notify(event: HostEvent, push: boolean): void {
    if (event.kind === 'permission' && [...this.approvals.values()].some((p) => p.approval.sessionId === event.sessionId)) {
      return; // The approval request itself already told the phone.
    }
    for (const deviceId of this.onlineDevices) {
      void this.sendTo(deviceId, event);
    }
    if (push) {
      const title = { permission: 'Claude needs your approval', done: 'Claude finished', idle: 'Claude is waiting for you' }[event.kind];
      const body = [event.project, event.toolName].filter(Boolean).join(' · ');
      this.pushToOffline({ title, body, tag: `${event.kind}-${event.sessionId ?? ''}`, sessionId: event.sessionId });
    }
  }

  /** True when at least one phone is paired, so asking it for approvals makes sense. */
  get canApprove(): boolean {
    return this.status === 'online' && this.deviceCount > 0;
  }

  /** Sends a permission request to the phones. The hook waits for the answer in a response file. */
  requestApproval(approval: Approval, hookPid: number | undefined, push: boolean, toolInput?: Record<string, unknown>): void {
    fs.mkdirSync(RESPONSES_DIR, { recursive: true });
    fs.writeFileSync(path.join(RESPONSES_DIR, `${approval.requestId}.pending`), JSON.stringify({ expiresAt: approval.expiresAt }));
    this.approvals.set(approval.requestId, { approval, hookPid, toolInput });
    for (const deviceId of this.onlineDevices) {
      void this.sendTo(deviceId, { type: 'approval', approval });
    }
    if (push) {
      const firstLine = approval.input.split('\n')[0].slice(0, 140);
      this.pushToOffline({
        title: `Claude wants to use ${approval.toolName}`,
        body: `${approval.project}: ${firstLine}`,
        tag: approval.requestId,
        sessionId: approval.sessionId,
        requestId: approval.requestId,
      });
    }
    if (!this.approvalTimer) {
      this.approvalTimer = setInterval(() => this.checkApprovals(), APPROVAL_CHECK_MS);
    }
  }

  /** Tells the hook to stop waiting so Claude Code asks as usual (no phone answer). */

  private writeResponse(requestId: string, response: HookResponse): void {
    try {
      writeHookResponse(requestId, response);
    } catch (err) {
      this.options.log(`Could not answer request ${requestId}: ${(err as Error).message}`);
    }
  }

  /** Whether a phone can see an approval request now (connected) or soon (push). */
  get hasReachableDevice(): boolean {
    return this.onlineDevices.size > 0 || (this.identity?.devices ?? []).some((d) => d.push);
  }

  /** For phone-driven sessions: resolves with the phone's answer, or undefined if it never came. */
  askApproval(approval: Approval, push: boolean, signal: AbortSignal, toolInput?: Record<string, unknown>): Promise<PhoneDecision | undefined> {
    return new Promise((resolve) => {
      this.approvals.set(approval.requestId, { approval, resolve, toolInput });
      signal.addEventListener('abort', () => this.resolveApproval(approval.requestId, 'computer'), { once: true });
      for (const deviceId of this.onlineDevices) {
        void this.sendTo(deviceId, { type: 'approval', approval });
      }
      if (push) {
        this.pushToOffline({
          title: `Claude wants to use ${approval.toolName}`,
          body: `${approval.project}: ${approval.input.split('\n')[0].slice(0, 140)}`,
          tag: approval.requestId,
          sessionId: approval.sessionId,
          requestId: approval.requestId,
        });
      }
      if (!this.approvalTimer) {
        this.approvalTimer = setInterval(() => this.checkApprovals(), APPROVAL_CHECK_MS);
      }
    });
  }

  /** Tells phones that a phone-driven session changed state (running, idle…). */
  broadcastLive(sessionId: string, state: LiveState, error?: string): void {
    for (const deviceId of this.onlineDevices) {
      void this.sendTo(deviceId, { type: 'live', sessionId, state, error });
    }
    this.lastStateJson = ''; // Session list carries the live state too.
  }

  /** Requests answered in VS Code (the hook was cancelled) or expired are withdrawn from the phones. */
  private checkApprovals(): void {
    const now = Date.now();
    for (const [requestId, pending] of this.approvals) {
      if (now > pending.approval.expiresAt) {
        this.resolveApproval(requestId, 'timeout');
      } else if (pending.hookPid && !processAlive(pending.hookPid)) {
        this.resolveApproval(requestId, 'computer');
      }
    }
    if (this.approvals.size === 0) {
      clearInterval(this.approvalTimer);
      this.approvalTimer = undefined;
    }
  }

  private resolveApproval(requestId: string, by: 'phone' | 'computer' | 'timeout', behavior?: 'allow' | 'deny', updatedInput?: Record<string, unknown>): void {
    const pending = this.approvals.get(requestId);
    if (!pending) {
      return;
    }
    this.approvals.delete(requestId);
    if (pending.resolve) {
      pending.resolve(behavior ? { behavior, updatedInput } : undefined);
    } else if (by !== 'phone') {
      // The hook is gone or giving up: clean up what it would have removed.
      fs.rmSync(path.join(RESPONSES_DIR, `${requestId}.pending`), { force: true });
      fs.rmSync(path.join(RESPONSES_DIR, `${requestId}.json`), { force: true });
    }
    for (const deviceId of this.onlineDevices) {
      void this.sendTo(deviceId, { type: 'approval_resolved', requestId, by, behavior });
    }
    this.emit('approvalResolved', { approval: pending.approval, by, behavior });
  }

  // ---------- Web Push ----------

  private pushToOffline(body: PushBody): void {
    for (const device of this.identity?.devices ?? readDevices()) {
      if (device.push && !this.onlineDevices.has(device.id)) {
        void this.sendPush(device, body).catch((err) => this.options.log(`Push failed: ${(err as Error).message}`));
      }
    }
  }

  private async sendPush(device: PairedDevice, body: PushBody): Promise<void> {
    const key = this.keyFor(device.id);
    if (!key || !device.push || !this.identity) {
      return;
    }
    let payload = '';
    for (const max of [600, 200, 60]) {
      const trimmed = { ...body, body: body.body.slice(0, max) };
      const envelope: PushEnvelope = { v: PROTOCOL_VERSION, room: this.identity.room, sealed: await seal(await key, 'h2d', trimmed) };
      payload = JSON.stringify(envelope);
      if (payload.length <= MAX_PUSH_PAYLOAD) {
        break;
      }
    }
    if (payload.length > MAX_PUSH_PAYLOAD) {
      return;
    }
    this.sendFrame({ t: 'push', subscription: device.push, payload, ttl: 600, urgency: 'high' });
  }

  // ---------- Connection ----------

  private setStatus(status: RemoteStatus): void {
    if (this.status !== status) {
      this.status = status;
      this.emit('status', status);
    }
  }

  private connect(): void {
    if (this.disposed || !this.identity) {
      return;
    }
    this.setStatus('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(relayWebSocketUrl(this.options.relayUrl));
    } catch (err) {
      this.options.log(`Invalid relay URL: ${(err as Error).message}`);
      this.setStatus('offline');
      return;
    }
    this.ws = ws;
    ws.on('open', () => {
      this.backoffMs = 1_000;
      this.sendFrame({
        t: 'join',
        room: this.identity!.room,
        role: 'host',
        id: this.hostId,
        token: this.options.token || undefined,
      });
    });
    ws.on('message', (raw) => {
      let frame: RelayFrame;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      this.handleFrame(frame).catch((err) => this.options.log(`Remote: ${(err as Error).message}`));
    });
    ws.on('error', (err) => this.options.log(`Relay connection error: ${err.message}`));
    ws.on('close', (code) => {
      if (this.ws !== ws) {
        return;
      }
      this.ws = undefined;
      this.onlineDevices.clear();
      this.subscriptions.clear();
      this.updateTailTimer();
      this.setStatus('offline');
      this.emit('devices');
      if (!this.disposed && code !== 4001) {
        this.reconnectTimer = setTimeout(() => this.connect(), this.backoffMs);
        this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
      }
    });
  }

  private sendFrame(frame: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  private async handleFrame(frame: RelayFrame): Promise<void> {
    switch (frame.t) {
      case 'joined':
        this.setStatus('online');
        for (const peer of frame.peers) {
          if (peer.role === 'device') {
            this.deviceOnline(peer.id);
          }
        }
        return;
      case 'peer':
        if (frame.role !== 'device') {
          return;
        }
        if (frame.online) {
          this.deviceOnline(frame.id);
        } else {
          this.onlineDevices.delete(frame.id);
          this.subscriptions.delete(frame.id);
          this.updateTailTimer();
          this.emit('devices');
        }
        return;
      case 'msg':
        if (frame.role === 'device') {
          await this.handleDeviceData(frame.from, frame.data);
        }
        return;
      case 'error':
        this.options.log(`Relay: ${frame.message}`);
        return;
      case 'push_result':
        if (frame.gone) {
          // The phone unsubscribed or the subscription expired.
          for (const device of this.identity?.devices ?? []) {
            if (device.push?.endpoint === frame.endpoint) {
              setDevicePush(device.id, undefined);
            }
          }
          if (this.identity) {
            this.identity.devices = readDevices();
          }
        } else if (!frame.ok) {
          this.options.log('The relay could not deliver a push notification.');
        }
        return;
    }
  }

  private deviceOnline(deviceId: string): void {
    if (!this.isPaired(deviceId)) {
      return; // Possibly a phone about to pair; it becomes "online" once paired.
    }
    this.onlineDevices.add(deviceId);
    this.emit('devices');
    void this.sendState(deviceId);
    void this.sendPendingApprovals(deviceId);
  }

  private async sendPendingApprovals(deviceId: string): Promise<void> {
    for (const { approval } of this.approvals.values()) {
      await this.sendTo(deviceId, { type: 'approval', approval });
    }
  }

  private isPaired(deviceId: string): boolean {
    if (!this.identity) {
      return false;
    }
    if (!this.identity.devices.some((d) => d.id === deviceId)) {
      // Another window may have paired it since we loaded the identity.
      this.identity.devices = readDevices();
    }
    return this.identity.devices.some((d) => d.id === deviceId);
  }

  private keyFor(deviceId: string): Promise<CryptoKey> | undefined {
    const identity = this.identity;
    const device = identity?.devices.find((d) => d.id === deviceId);
    if (!identity || !device) {
      return undefined;
    }
    let key = this.keys.get(deviceId);
    if (!key) {
      key = deriveSharedKey(identity.privateKey, device.pk, identity.publicKey, device.pk);
      this.keys.set(deviceId, key);
    }
    return key;
  }

  private async sendTo(deviceId: string, body: HostMessage): Promise<void> {
    const key = this.keyFor(deviceId);
    if (!key) {
      return;
    }
    const data: WireData = { type: 'sealed', deviceId, sealed: await seal(await key, 'h2d', body) };
    this.sendFrame({ t: 'send', to: deviceId, data });
  }

  // ---------- Device messages ----------

  private async handleDeviceData(from: string, data: WireData): Promise<void> {
    if (data?.type === 'pair') {
      await this.handlePair(from, data);
      return;
    }
    if (data?.type !== 'sealed' || data.deviceId !== from || !this.isPaired(from)) {
      return;
    }
    let body: DeviceMessage;
    try {
      body = (await this.opener.open(await this.keyFor(from)!, 'd2h', data.sealed)) as DeviceMessage;
    } catch (err) {
      this.options.log(`Dropped a message from ${from}: ${(err as Error).message}`);
      return;
    }
    if (!this.onlineDevices.has(from)) {
      this.onlineDevices.add(from);
      this.emit('devices');
    }
    switch (body.type) {
      case 'hello':
        await this.sendState(from);
        await this.sendPendingApprovals(from);
        return;
      case 'decision': {
        const pending = this.approvals.get(body.requestId);
        if (!pending || (body.behavior !== 'allow' && body.behavior !== 'deny')) {
          return;
        }
        const name = this.identity?.devices.find((d) => d.id === from)?.name ?? 'phone';
        const updatedInput = body.behavior === 'allow' ? answeredInput(pending.approval, pending.toolInput, body.answers) : undefined;
        if (pending.approval.questions && body.behavior === 'allow' && !updatedInput) {
          return; // A question needs at least one answer: wait for a valid one.
        }
        const message = pending.approval.questions
          ? `The user dismissed the question from their phone (${name}).`
          : `The user denied this from their phone (${name}).`;
        if (!pending.resolve) this.writeResponse(body.requestId, {
          behavior: body.behavior,
          message: body.behavior === 'deny' ? message : undefined,
          updatedInput,
        });
        this.resolveApproval(body.requestId, 'phone', body.behavior, updatedInput);
        this.emit('decided', { approval: pending.approval, behavior: body.behavior, deviceName: name });
        return;
      }
      case 'push_subscription':
        this.updatePushSubscription(from, body.subscription);
        return;
      case 'prompt':
        await this.handlePrompt(from, body);
        return;
      case 'interrupt': {
        const handler = this.options.prompts?.();
        if (handler?.stateOf(body.sessionId)) {
          await handler.interrupt(body.sessionId).catch((err) => this.options.log(`Interrupt failed: ${(err as Error).message}`));
        }
        return;
      }
      case 'subscribe':
        await this.subscribe(from, body.sessionId);
        return;
      case 'unsubscribe':
        this.subscriptions.delete(from);
        this.updateTailTimer();
        return;
    }
  }

  private async handlePrompt(deviceId: string, body: Extract<DeviceMessage, { type: 'prompt' }>): Promise<void> {
    const ack = (sessionId?: string, error?: string) => this.sendTo(deviceId, { type: 'prompt_ack', clientId: String(body.clientId), sessionId, error });
    const handler = this.options.prompts?.();
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!handler) {
      await ack(body.sessionId, 'Sending messages from the phone is turned off on this computer.');
      return;
    }
    if (!text || text.length > MAX_PROMPT_CHARS) {
      await ack(body.sessionId, 'The message is empty or too long.');
      return;
    }
    let cwd: string | undefined;
    if (body.sessionId) {
      cwd = this.catalog.summaryFor(body.sessionId)?.cwd;
      if (!cwd) {
        this.currentSessions();
        cwd = this.catalog.summaryFor(body.sessionId)?.cwd;
      }
      if (!cwd) {
        return; // Another window owns this session.
      }
    } else {
      cwd = this.options.folders().find((f) => f === body.cwd);
      if (!cwd) {
        return; // Not one of this window's folders: another window will answer.
      }
    }
    try {
      const sessionId = await handler.prompt(text, { sessionId: body.sessionId, cwd });
      if (!body.sessionId) {
        // A new transcript: wait until the file exists so the phone can open it right away.
        for (let i = 0; i < 50 && !this.catalog.fileFor(sessionId); i++) {
          this.currentSessions();
          if (!this.catalog.fileFor(sessionId)) await new Promise((r) => setTimeout(r, 200));
        }
        this.lastStateJson = '';
        this.broadcastStateIfChanged();
      }
      await ack(sessionId);
    } catch (err) {
      await ack(body.sessionId, (err as Error).message);
    }
  }

  private updatePushSubscription(deviceId: string, sub: WebPushSubscription | null): void {
    const valid =
      sub && typeof sub.endpoint === 'string' && sub.endpoint.startsWith('https://') && typeof sub.keys?.p256dh === 'string' && typeof sub.keys?.auth === 'string'
        ? { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }
        : undefined;
    const current = this.identity?.devices.find((d) => d.id === deviceId)?.push;
    if (JSON.stringify(current) === JSON.stringify(valid)) {
      return;
    }
    setDevicePush(deviceId, valid);
    if (this.identity) {
      this.identity.devices = readDevices();
    }
    this.options.log(valid ? 'A phone enabled push notifications.' : 'A phone disabled push notifications.');
  }

  private async handlePair(from: string, data: Extract<WireData, { type: 'pair' }>): Promise<void> {
    const pairing = this.pairing;
    if (!pairing || Date.now() > pairing.expires || data.deviceId !== from) {
      return; // Not ours: another window may be the one pairing.
    }
    if (!(await verifyPairingProof(pairing.secret, data.deviceId, data.pk, data.proof))) {
      this.options.log('Rejected a pairing attempt with an invalid proof.');
      return;
    }
    this.pairing = undefined; // One phone per QR code.
    const device = { id: data.deviceId, name: String(data.name || 'Phone').slice(0, 60), pk: data.pk, pairedAt: Date.now() };
    addDevice(device);
    this.identity!.devices = readDevices();
    this.keys.delete(device.id);
    this.onlineDevices.add(device.id);
    await this.sendTo(device.id, { type: 'paired', hostName: this.options.windowName });
    await this.sendState(device.id);
    this.emit('paired', device);
    this.emit('devices');
  }

  // ---------- Sessions ----------

  private currentSessions() {
    const handler = this.options.prompts?.();
    return this.catalog.list(this.options.roots()).map((s) => {
      const live = handler?.stateOf(s.id);
      return live ? { ...s, live } : s;
    });
  }

  private stateMessage(sessions = this.currentSessions()): HostMessage {
    return {
      type: 'state',
      hostId: this.hostId,
      window: this.options.windowName,
      sessions,
      folders: this.options.folders(),
      canPrompt: !!this.options.prompts?.(),
    };
  }

  private async sendState(deviceId: string): Promise<void> {
    await this.sendTo(deviceId, this.stateMessage());
  }

  private broadcastStateIfChanged(): void {
    if (this.onlineDevices.size === 0) {
      return;
    }
    const sessions = this.currentSessions();
    const json = JSON.stringify(sessions);
    if (json === this.lastStateJson) {
      return;
    }
    this.lastStateJson = json;
    const message = this.stateMessage(sessions);
    for (const deviceId of this.onlineDevices) {
      void this.sendTo(deviceId, message);
    }
  }

  private async subscribe(deviceId: string, sessionId: string): Promise<void> {
    let file = this.catalog.fileFor(sessionId);
    if (!file) {
      this.currentSessions();
      file = this.catalog.fileFor(sessionId);
    }
    if (!file) {
      return; // Belongs to another window.
    }
    const tail = new TranscriptTail(file);
    this.subscriptions.set(deviceId, { sessionId, tail });
    this.updateTailTimer();
    await this.sendEntries(deviceId, sessionId, tail.initial(), true);
  }

  private async sendEntries(deviceId: string, sessionId: string, entries: RemoteEntry[], replace: boolean): Promise<void> {
    if (entries.length === 0 && !replace) {
      return;
    }
    for (let i = 0; i < Math.max(entries.length, 1); i += ENTRY_CHUNK) {
      await this.sendTo(deviceId, {
        type: 'entries',
        sessionId,
        entries: entries.slice(i, i + ENTRY_CHUNK),
        replace: replace && i === 0,
      });
    }
  }

  private updateTailTimer(): void {
    if (this.subscriptions.size > 0 && !this.tailTimer) {
      this.tailTimer = setInterval(() => this.pollTails(), TAIL_POLL_MS);
    } else if (this.subscriptions.size === 0 && this.tailTimer) {
      clearInterval(this.tailTimer);
      this.tailTimer = undefined;
    }
  }

  private pollTails(): void {
    for (const [deviceId, sub] of this.subscriptions) {
      const entries = sub.tail.poll();
      if (entries.length > 0) {
        void this.sendEntries(deviceId, sub.sessionId, entries, false);
      }
    }
  }
}
