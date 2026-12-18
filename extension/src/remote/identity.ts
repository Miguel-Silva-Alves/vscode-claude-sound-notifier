import * as fs from 'fs';
import * as path from 'path';
import type { WebPushSubscription } from '../../../protocol/index';
import { exportPrivateKey, exportPublicKey, generateKeyPair, importPrivateKey, randomId } from '../../../protocol/index';
import { REMOTE_IDENTITY_PATH } from '../paths';

export interface PairedDevice {
  id: string;
  name: string;
  pk: string;
  pairedAt: number;
  /** Web Push subscription of the phone, if it enabled notifications. */
  push?: WebPushSubscription;
}

interface IdentityFile {
  version: 1;
  room: string;
  publicKey: string;
  privateKey: JsonWebKey;
  devices: PairedDevice[];
}

export interface HostIdentity {
  room: string;
  publicKey: string;
  privateKey: CryptoKey;
  devices: PairedDevice[];
}

/**
 * The host identity lives in a file rather than in VS Code state so every window shares the same keys,
 * room and paired devices. It holds a private key, so it is written with owner-only permissions.
 */
export async function loadIdentity(): Promise<HostIdentity> {
  let file = readFile();
  if (!file) {
    const pair = await generateKeyPair();
    file = {
      version: 1,
      room: randomId(24),
      publicKey: await exportPublicKey(pair.publicKey),
      privateKey: await exportPrivateKey(pair.privateKey),
      devices: [],
    };
    writeFile(file);
  }
  return {
    room: file.room,
    publicKey: file.publicKey,
    privateKey: await importPrivateKey(file.privateKey),
    devices: file.devices,
  };
}

/** Re-reads only the device list (another window may have paired a phone). */
export function readDevices(): PairedDevice[] {
  return readFile()?.devices ?? [];
}

export function addDevice(device: PairedDevice): void {
  const file = readFile();
  if (!file) {
    throw new Error('Remote identity missing');
  }
  file.devices = [...file.devices.filter((d) => d.id !== device.id), device];
  writeFile(file);
}

export function setDevicePush(deviceId: string, push: WebPushSubscription | undefined): void {
  const file = readFile();
  const device = file?.devices.find((d) => d.id === deviceId);
  if (!file || !device) {
    return;
  }
  if (push) {
    device.push = push;
  } else {
    delete device.push;
  }
  writeFile(file);
}

export function removeAllDevices(): void {
  const file = readFile();
  if (!file) {
    return;
  }
  file.devices = [];
  // A new room means unpaired phones can't even reach us through the relay any more.
  file.room = randomId(24);
  writeFile(file);
}

function readFile(): IdentityFile | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(REMOTE_IDENTITY_PATH, 'utf8')) as IdentityFile;
    return parsed.version === 1 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeFile(file: IdentityFile): void {
  fs.mkdirSync(path.dirname(REMOTE_IDENTITY_PATH), { recursive: true });
  const tmp = `${REMOTE_IDENTITY_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, REMOTE_IDENTITY_PATH);
}
