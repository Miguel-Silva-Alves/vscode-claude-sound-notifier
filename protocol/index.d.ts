// Types for index.js, plus the message shapes exchanged through the relay.

export const PROTOCOL_VERSION: number;

export function b64u(bytes: Uint8Array | ArrayBuffer): string;
export function unb64u(str: string): Uint8Array;
export function randomId(bytes?: number): string;

export function generateKeyPair(): Promise<CryptoKeyPair>;
export function exportPublicKey(key: CryptoKey): Promise<string>;
export function exportPrivateKey(key: CryptoKey): Promise<JsonWebKey>;
export function importPrivateKey(jwk: JsonWebKey): Promise<CryptoKey>;
export function importPublicKey(b64: string): Promise<CryptoKey>;
export function deriveSharedKey(
  privateKey: CryptoKey,
  peerPublicB64: string,
  hostPublicB64: string,
  devicePublicB64: string,
): Promise<CryptoKey>;

export function pairingProof(secretB64: string, deviceId: string, devicePublicB64: string): Promise<string>;
export function verifyPairingProof(
  secretB64: string,
  deviceId: string,
  devicePublicB64: string,
  proofB64: string,
): Promise<boolean>;
export function encodePairingLink(appUrl: string, info: PairingInfo): string;
export function decodePairingFragment(hash: string): PairingInfo | undefined;

export type Direction = 'h2d' | 'd2h';
export interface Sealed {
  iv: string;
  ct: string;
}
export function seal(key: CryptoKey, direction: Direction, body: unknown): Promise<Sealed>;
export class Opener {
  open(key: CryptoKey, direction: Direction, sealed: Sealed): Promise<unknown>;
}

// ---------- Pairing link (QR) ----------

export interface PairingInfo {
  v: number;
  /** WebSocket URL of the relay. */
  relay: string;
  /** Optional access token required by the relay. */
  token?: string;
  room: string;
  /** Host public key (raw P-256, base64url). */
  pk: string;
  /** One-time pairing secret. */
  s: string;
  /** Display name of the computer. */
  name: string;
}

// ---------- Relay frames (plaintext JSON) ----------

export type Role = 'host' | 'device';

export type ClientFrame =
  | { t: 'join'; room: string; role: Role; id: string; token?: string }
  | { t: 'send'; to?: string; data: WireData }
  /** Hosts only: ask the relay to deliver a Web Push message, signed with the relay's VAPID key. */
  | { t: 'push'; subscription: WebPushSubscription; payload: string; ttl?: number; urgency?: 'normal' | 'high'; topic?: string };

export type RelayFrame =
  | { t: 'joined'; peers: { id: string; role: Role }[] }
  | { t: 'peer'; id: string; role: Role; online: boolean }
  | { t: 'msg'; from: string; role: Role; data: WireData }
  | { t: 'error'; message: string }
  | { t: 'push_result'; endpoint: string; ok: boolean; gone?: boolean };

// ---------- Web Push ----------

export interface WebPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** What the push service carries: only the sealed body is meaningful, and only to the phone. */
export interface PushEnvelope {
  v: number;
  room: string;
  sealed: Sealed;
}

/** Sealed inside a PushEnvelope (direction 'h2d'). */
export interface PushBody {
  title: string;
  body: string;
  tag: string;
  sessionId?: string;
  requestId?: string;
}

/** What travels inside 'send'/'msg'. Only the pairing request is not encrypted (it is HMAC-authenticated). */
export type WireData =
  | { type: 'pair'; deviceId: string; pk: string; name: string; proof: string }
  | { type: 'sealed'; deviceId: string; sealed: Sealed };

// ---------- Encrypted bodies ----------

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string;
  project: string;
  updatedAt: number;
}

export type EntryKind = 'user' | 'assistant' | 'tool_use' | 'tool_result';

export interface RemoteEntry {
  id: string;
  ts: number;
  kind: EntryKind;
  text: string;
  toolName?: string;
  isError?: boolean;
}

export interface Approval {
  requestId: string;
  sessionId?: string;
  project: string;
  toolName: string;
  /** Human-readable summary of what the tool will do (command, file and diff…). */
  input: string;
  expiresAt: number;
}

export type DeviceMessage =
  | { type: 'hello' }
  | { type: 'subscribe'; sessionId: string }
  | { type: 'unsubscribe' }
  | { type: 'decision'; requestId: string; behavior: 'allow' | 'deny' }
  | { type: 'push_subscription'; subscription: WebPushSubscription | null };

export type HostMessage =
  | { type: 'paired'; hostName: string }
  | { type: 'state'; hostId: string; window: string; sessions: SessionSummary[] }
  | { type: 'entries'; sessionId: string; entries: RemoteEntry[]; replace: boolean }
  | { type: 'event'; kind: 'permission' | 'done' | 'idle'; sessionId?: string; project: string; toolName?: string }
  | { type: 'approval'; approval: Approval }
  | { type: 'approval_resolved'; requestId: string; by: 'phone' | 'computer' | 'timeout'; behavior?: 'allow' | 'deny' };
