import { createHash } from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { gunzipSync } from 'zlib';
import type * as AgentSdk from '@anthropic-ai/claude-agent-sdk';
import { NOTIFIER_DIR } from '../paths';

/**
 * The Claude Agent SDK is not shipped inside the extension: its license doesn't let us redistribute it.
 * On first use we download the exact, pinned packages from the npm registry (verified against the
 * sha512 hashes in resources/agent-sdk.json) into ~/.claude/claude-sound-notifier/agent-sdk/<version>.
 */

export interface ManifestPackage {
  name: string;
  version: string;
  resolved: string;
  integrity: string;
}

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const ALLOWED_HOST = 'registry.npmjs.org';

let loading: Promise<typeof AgentSdk> | undefined;

export function readManifest(extensionPath: string): ManifestPackage[] {
  const file = path.join(extensionPath, 'resources', 'agent-sdk.json');
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { packages: ManifestPackage[] }).packages;
}

function sdkDir(packages: ManifestPackage[]): string {
  const sdk = packages.find((p) => p.name === '@anthropic-ai/claude-agent-sdk');
  if (!sdk) {
    throw new Error('agent-sdk.json does not list the Agent SDK');
  }
  return path.join(NOTIFIER_DIR, 'agent-sdk', sdk.version);
}

/** Loads the SDK, downloading it first if needed. Concurrent callers share one download. */
export function loadAgentSdk(packages: ManifestPackage[], log: (m: string) => void): Promise<typeof AgentSdk> {
  if (!loading) {
    loading = (async () => {
      const root = sdkDir(packages);
      if (!fs.existsSync(path.join(root, '.complete'))) {
        await install(packages, root, log);
      }
      const entry = path.join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
      // A real dynamic import: the SDK is an ES module living outside the extension bundle.
      return (await import(pathToFileURL(entry).href)) as typeof AgentSdk;
    })();
    loading.catch(() => (loading = undefined)); // Allow a retry after a failure.
  }
  return loading;
}

async function install(packages: ManifestPackage[], root: string, log: (m: string) => void): Promise<void> {
  const staging = `${root}.tmp-${process.pid}-${Date.now()}`;
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    for (const pkg of packages) {
      log(`Downloading ${pkg.name}@${pkg.version} from npm…`);
      const tgz = await download(pkg.resolved);
      const digest = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
      if (digest !== pkg.integrity) {
        throw new Error(`Integrity check failed for ${pkg.name}@${pkg.version}`);
      }
      extractTarball(gunzipSync(tgz), path.join(staging, 'node_modules', ...pkg.name.split('/')));
    }
    fs.writeFileSync(path.join(staging, '.complete'), new Date().toISOString());
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(root), { recursive: true });
    fs.renameSync(staging, root);
    log(`Claude Agent SDK ready in ${root}`);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

function download(url: string, redirects = 0): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== ALLOWED_HOST) {
      reject(new Error(`Refusing to download from ${parsed.host}`));
      return;
    }
    const req = https.get(url, { timeout: DOWNLOAD_TIMEOUT_MS }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location && redirects < 5) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).toString(), redirects + 1));
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new Error(`Download failed (${status}) for ${url}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_DOWNLOAD_BYTES) {
          req.destroy(new Error('Download too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Download timed out')));
    req.on('error', reject);
  });
}

/** Minimal tar reader for npm tarballs: regular files and directories, ustar prefixes, PAX and GNU long names. */
export function extractTarball(tar: Buffer, dest: string): void {
  const root = path.resolve(dest);
  let offset = 0;
  let longName: string | undefined;
  const str = (start: number, len: number) => tar.toString('utf8', start, start + len).replace(/\0.*$/s, '');
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      break;
    }
    const name = str(offset, 100);
    const size = parseInt(str(offset + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = str(offset + 345, 155);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (type === 'x') {
      const match = /\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      longName = match?.[1];
      continue;
    }
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }
    if (type === 'g') {
      continue;
    }
    const fullName = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = undefined;
    // npm tarballs put everything under one top folder (usually "package/").
    const rel = fullName.split('/').slice(1).join('/');
    if (!rel) {
      continue;
    }
    const target = path.resolve(root, rel);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`Unsafe path in tarball: ${fullName}`);
    }
    if (type === '5') {
      fs.mkdirSync(target, { recursive: true });
    } else if (type === '0' || type === '7') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }
    // Links and other entry types are skipped: npm packages don't need them.
  }
}
