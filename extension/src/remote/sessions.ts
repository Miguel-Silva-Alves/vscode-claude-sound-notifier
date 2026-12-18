import * as fs from 'fs';
import * as path from 'path';
import type { RemoteEntry, SessionSummary } from '../../../protocol/index';
import { CLAUDE_PROJECTS_DIR } from '../paths';

/** Sessions untouched for longer than this are not listed. */
const RECENT_MS = 3 * 24 * 60 * 60_000;
const MAX_SESSIONS = 30;
/** How much of a transcript's tail is replayed when a phone opens a session. */
const INITIAL_TAIL_BYTES = 3 * 1024 * 1024;
const INITIAL_MAX_ENTRIES = 300;
const TITLE_SCAN_BYTES = 256 * 1024;
const MAX_TEXT = 4000;
const MAX_TOOL_RESULT = 1500;

/** Claude Code names a project folder after its cwd with every non-alphanumeric character turned into '-'. */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

interface TitleCacheEntry {
  mtimeMs: number;
  title: string;
  cwd: string;
}

/**
 * Finds the Claude Code sessions that belong to this window by reading transcripts in ~/.claude/projects.
 * Reading files (rather than talking to Claude) means it works the same for the VS Code panel and the CLI.
 */
export class SessionCatalog {
  private readonly titles = new Map<string, TitleCacheEntry>();
  private readonly files = new Map<string, string>();
  private readonly summaries = new Map<string, SessionSummary>();

  /** roots: workspace folders, or undefined for every project on the machine. */
  list(roots: string[] | undefined): SessionSummary[] {
    const prefixes = roots?.map(projectDirName);
    let dirs: string[];
    try {
      dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR);
    } catch {
      return [];
    }
    const now = Date.now();
    const found: { id: string; file: string; mtimeMs: number }[] = [];
    for (const dir of dirs) {
      // Prefix match also catches sessions started in a subfolder of the workspace.
      if (prefixes && !prefixes.some((p) => dir === p || dir.startsWith(p + '-'))) {
        continue;
      }
      const full = path.join(CLAUDE_PROJECTS_DIR, dir);
      let names: string[];
      try {
        names = fs.readdirSync(full);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) {
          continue;
        }
        const file = path.join(full, name);
        try {
          const { mtimeMs } = fs.statSync(file);
          if (now - mtimeMs <= RECENT_MS) {
            found.push({ id: name.slice(0, -'.jsonl'.length), file, mtimeMs });
          }
        } catch {
          // Deleted meanwhile.
        }
      }
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found.slice(0, MAX_SESSIONS).map(({ id, file, mtimeMs }) => {
      this.files.set(id, file);
      const meta = this.describe(file, mtimeMs);
      const summary = { id, title: meta.title, cwd: meta.cwd, project: path.basename(meta.cwd) || meta.cwd, updatedAt: mtimeMs };
      this.summaries.set(id, summary);
      return summary;
    });
  }

  summaryFor(sessionId: string): SessionSummary | undefined {
    return this.summaries.get(sessionId);
  }

  fileFor(sessionId: string): string | undefined {
    return this.files.get(sessionId);
  }

  private describe(file: string, mtimeMs: number): TitleCacheEntry {
    const cached = this.titles.get(file);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached;
    }
    let title = '';
    let cwd = '';
    // The newest AI title sits near the end; the first prompt and cwd near the start.
    for (const line of readTail(file, TITLE_SCAN_BYTES).lines.reverse()) {
      const obj = parse(line);
      if (obj?.type === 'ai-title' && typeof obj.aiTitle === 'string') {
        title = obj.aiTitle;
        break;
      }
    }
    for (const line of readHead(file, TITLE_SCAN_BYTES)) {
      const obj = parse(line);
      if (!cwd && typeof obj?.cwd === 'string') {
        cwd = obj.cwd;
      }
      if (!title && obj?.type === 'user' && !obj.isMeta && !obj.isSidechain) {
        const text = userText(obj.message?.content);
        if (text) {
          title = text.slice(0, 80);
        }
      }
      if (title && cwd) {
        break;
      }
    }
    const entry = { mtimeMs, title: title || 'Untitled session', cwd };
    this.titles.set(file, entry);
    return entry;
  }
}

/** Follows one transcript file and turns new lines into entries for the phone. */
export class TranscriptTail {
  private offset = 0;

  constructor(private readonly file: string) {}

  /** Recent history, then remembers where to continue from. */
  initial(): RemoteEntry[] {
    const { lines, end } = readTail(this.file, INITIAL_TAIL_BYTES);
    this.offset = end;
    return lines.flatMap(convertLine).slice(-INITIAL_MAX_ENTRIES);
  }

  /** New entries since the last call; empty if nothing changed. */
  poll(): RemoteEntry[] {
    let size: number;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return [];
    }
    if (size < this.offset) {
      // Rewritten or truncated: start over from the tail.
      return this.initial();
    }
    if (size === this.offset) {
      return [];
    }
    // Only consume complete lines, so a line (or a multi-byte character) is never split.
    const buf = readBytes(this.file, this.offset, size);
    const lastNewline = buf.lastIndexOf(0x0a);
    if (lastNewline < 0) {
      return [];
    }
    this.offset += lastNewline + 1;
    return buf.subarray(0, lastNewline).toString('utf8').split('\n').flatMap(convertLine);
  }
}

// ---------- Transcript parsing ----------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

function parse(line: string): Json | undefined {
  if (!line.trim()) {
    return undefined;
  }
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}

/** Strips the context Claude Code injects around a prompt (reminders, IDE selections…). */
function cleanUserText(text: string): string {
  return text
    .replace(/<(system-reminder|ide_[a-z_]+|command-[a-z-]+|local-command-[a-z-]+)>[\s\S]*?<\/\1>/g, '')
    .trim();
}

function userText(content: Json): string {
  if (typeof content === 'string') {
    return cleanUserText(content);
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter((b: Json) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: Json) => cleanUserText(b.text))
    .filter(Boolean)
    .join('\n\n');
}

function toolResultText(content: Json): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((b: Json) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** A short, readable line for a tool call: the command, the file, the pattern… */
export function describeToolInput(name: string, input: Json): string {
  if (!input || typeof input !== 'object') {
    return '';
  }
  const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description;
  if (typeof pick === 'string' && Object.keys(input).length <= 2) {
    return pick;
  }
  if (name === 'Edit' && typeof input.file_path === 'string') {
    return `${input.file_path}\n--- old\n${input.old_string ?? ''}\n+++ new\n${input.new_string ?? ''}`;
  }
  return JSON.stringify(input, null, 2);
}

export function convertLine(line: string): RemoteEntry[] {
  const obj = parse(line);
  if (!obj || obj.isSidechain || obj.isMeta || (obj.type !== 'user' && obj.type !== 'assistant')) {
    return [];
  }
  const content = obj.message?.content;
  const ts = Date.parse(obj.timestamp) || Date.now();
  const base = String(obj.uuid ?? `${ts}`);
  const out: RemoteEntry[] = [];

  if (obj.type === 'user') {
    if (typeof content === 'string') {
      const text = cleanUserText(content);
      if (text) {
        out.push({ id: base, ts, kind: 'user', text: truncate(text, MAX_TEXT) });
      }
      return out;
    }
    if (!Array.isArray(content)) {
      return out;
    }
    content.forEach((block: Json, i: number) => {
      if (block?.type === 'text') {
        const text = cleanUserText(block.text ?? '');
        if (text) {
          out.push({ id: `${base}:${i}`, ts, kind: 'user', text: truncate(text, MAX_TEXT) });
        }
      } else if (block?.type === 'tool_result') {
        out.push({
          id: `${base}:${i}`,
          ts,
          kind: 'tool_result',
          text: truncate(toolResultText(block.content), MAX_TOOL_RESULT),
          isError: block.is_error === true,
        });
      }
    });
    return out;
  }

  if (!Array.isArray(content)) {
    return out;
  }
  content.forEach((block: Json, i: number) => {
    if (block?.type === 'text' && block.text?.trim()) {
      out.push({ id: `${base}:${i}`, ts, kind: 'assistant', text: truncate(block.text, MAX_TEXT) });
    } else if (block?.type === 'tool_use') {
      const name = String(block.name ?? 'tool');
      out.push({
        id: `${base}:${i}`,
        ts,
        kind: 'tool_use',
        toolName: name,
        text: truncate(describeToolInput(name, block.input), MAX_TEXT),
      });
    }
  });
  return out;
}

// ---------- File helpers ----------

function readBytes(file: string, start: number, end: number): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    const read = fs.readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function readRange(file: string, start: number, end: number): string {
  return readBytes(file, start, end).toString('utf8');
}

/** Complete lines from the last `bytes` of the file, and the offset where they end. */
function readTail(file: string, bytes: number): { lines: string[]; end: number } {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { lines: [], end: 0 };
  }
  const start = Math.max(0, size - bytes);
  const buf = readBytes(file, start, size);
  // A trailing partial line is still being written: leave it for poll().
  const lastNewline = buf.lastIndexOf(0x0a);
  if (lastNewline < 0) {
    return { lines: [], end: start };
  }
  const lines = buf.subarray(0, lastNewline).toString('utf8').split('\n');
  if (start > 0) {
    lines.shift(); // Partial first line.
  }
  return { lines, end: start + lastNewline + 1 };
}

function readHead(file: string, bytes: number): string[] {
  try {
    const size = fs.statSync(file).size;
    const lines = readRange(file, 0, Math.min(size, bytes)).split('\n');
    if (size > bytes) {
      lines.pop();
    }
    return lines;
  } catch {
    return [];
  }
}
