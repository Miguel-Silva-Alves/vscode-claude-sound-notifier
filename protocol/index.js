// Shared by the VS Code extension (bundled by esbuild) and the phone app (loaded as a native ES module).
// Only WebCrypto is used, so the same code runs in Node and in browsers.
//
// Security model: the relay only sees room ids and opaque ciphertext. The host's public key travels
// out of band in the QR code, so the phone knows it is talking to the right host; the phone proves it
// scanned the QR with an HMAC over its own key using the one-time pairing secret from the QR.

export const PROTOCOL_VERSION = 1;

/** Messages older than this are rejected, together with nonces already seen, to stop replays. */
const MAX_MESSAGE_AGE_MS = 5 * 60_000;

const subtle = () => {
  const s = globalThis.crypto && globalThis.crypto.subtle;
  if (!s) {
    throw new Error('WebCrypto is unavailable. The app must be served over HTTPS (or localhost).');
  }
  return s;
};

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64u(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomId(bytes = 16) {
  return b64u(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

// ---------- Keys ----------

export async function generateKeyPair() {
  return subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
}

export async function exportPublicKey(key) {
  return b64u(await subtle().exportKey('raw', key));
}

export async function exportPrivateKey(key) {
  return subtle().exportKey('jwk', key);
}

export async function importPrivateKey(jwk) {
  return subtle().importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
}

export async function importPublicKey(b64) {
  return subtle().importKey('raw', unb64u(b64), { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

/** AES-GCM key shared by one host identity and one device; both keys are bound into the HKDF info. */
export async function deriveSharedKey(privateKey, peerPublicB64, hostPublicB64, devicePublicB64) {
  const peer = await importPublicKey(peerPublicB64);
  const bits = await subtle().deriveBits({ name: 'ECDH', public: peer }, privateKey, 256);
  const hkdf = await subtle().importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: enc.encode(`claude-remote v${PROTOCOL_VERSION}|${hostPublicB64}|${devicePublicB64}`),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

// ---------- Pairing ----------

async function hmacKey(secretB64) {
  return subtle().importKey('raw', unb64u(secretB64), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function pairingProof(secretB64, deviceId, devicePublicB64) {
  const sig = await subtle().sign('HMAC', await hmacKey(secretB64), enc.encode(`${deviceId}|${devicePublicB64}`));
  return b64u(sig);
}

export async function verifyPairingProof(secretB64, deviceId, devicePublicB64, proofB64) {
  try {
    return await subtle().verify(
      'HMAC',
      await hmacKey(secretB64),
      unb64u(proofB64),
      enc.encode(`${deviceId}|${devicePublicB64}`),
    );
  } catch {
    return false;
  }
}

/** What the QR code carries, in the URL fragment (never sent to any server). */
export function encodePairingLink(appUrl, info) {
  return `${appUrl.replace(/\/+$/, '')}/#pair=${b64u(enc.encode(JSON.stringify(info)))}`;
}

export function decodePairingFragment(hash) {
  const m = /[#&]pair=([A-Za-z0-9_-]+)/.exec(hash);
  if (!m) return undefined;
  try {
    return JSON.parse(dec.decode(unb64u(m[1])));
  } catch {
    return undefined;
  }
}

// ---------- Sealed messages ----------

/** direction: 'h2d' (host to device) or 'd2h'. It is authenticated, so a message can't be reflected back. */
export async function seal(key, direction, body) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plain = enc.encode(JSON.stringify({ n: randomId(12), ts: Date.now(), body }));
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(direction) }, key, plain);
  return { iv: b64u(iv), ct: b64u(ct) };
}

/** Decrypts and checks freshness. Throws on tampering, replays or stale messages. */
export class Opener {
  constructor() {
    this.seen = new Map();
  }

  async open(key, direction, sealed) {
    const plain = await subtle().decrypt(
      { name: 'AES-GCM', iv: unb64u(sealed.iv), additionalData: enc.encode(direction) },
      key,
      unb64u(sealed.ct),
    );
    const { n, ts, body } = JSON.parse(dec.decode(plain));
    const now = Date.now();
    if (typeof ts !== 'number' || Math.abs(now - ts) > MAX_MESSAGE_AGE_MS) {
      throw new Error('stale message');
    }
    if (this.seen.has(n)) {
      throw new Error('replayed message');
    }
    this.seen.set(n, ts);
    if (this.seen.size > 5000) {
      for (const [k, t] of this.seen) {
        if (now - t > MAX_MESSAGE_AGE_MS) this.seen.delete(k);
      }
    }
    return body;
  }
}
