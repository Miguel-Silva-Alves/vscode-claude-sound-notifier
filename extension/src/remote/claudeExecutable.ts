import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

const EXE = process.platform === 'win32' ? 'claude.exe' : 'claude';

function isFile(p: string | undefined): p is string {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The Agent SDK needs a Claude Code executable. Its own per-platform binary is ~300 MB, too big to ship,
 * so we use one already on this machine: the configured path, the binary inside the official Claude Code
 * VS Code extension, or the `claude` CLI.
 */
export function findClaudeExecutable(configured: string | undefined): string | undefined {
  const fromSetting = configured?.trim().replace(/^~(?=$|[\\/])/, os.homedir());
  if (fromSetting) {
    return isFile(fromSetting) ? fromSetting : undefined;
  }

  const ext = vscode.extensions.getExtension('anthropic.claude-code');
  if (ext) {
    for (const rel of [['resources', 'native-binary', EXE], ['resources', 'claude-code', EXE], [EXE]]) {
      const candidate = path.join(ext.extensionPath, ...rel);
      if (isFile(candidate)) {
        return candidate;
      }
    }
  }

  for (const candidate of [
    path.join(os.homedir(), '.local', 'bin', EXE),
    path.join(os.homedir(), '.claude', 'local', EXE),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
  ]) {
    if (isFile(candidate)) {
      return candidate;
    }
  }

  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8' });
  const found = which.status === 0 ? which.stdout.split(/\r?\n/)[0]?.trim() : undefined;
  return isFile(found) ? found : undefined;
}
