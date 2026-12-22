#!/usr/bin/env node
// Invoked by Claude Code hooks. Reads the hook payload from stdin and drops it
// into the events folder watched by the "Sound Notifier for Claude Code" extension.
//
// For PermissionRequest, when remote approvals are active, it also waits for an answer from a paired
// phone (relayed by the extension through a response file) and prints the decision for Claude Code.
// In the VS Code panel the permission dialog is shown at the same time, and whichever answers first wins.
//
// It must never print anything else to stdout or fail loudly: Claude Code reads hook output.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE_DIR = path.join(os.homedir(), '.claude', 'claude-sound-notifier');
const EVENTS_DIR = path.join(BASE_DIR, 'events');
const RESPONSES_DIR = path.join(BASE_DIR, 'responses');
/** Touched regularly by the extension while a phone is paired and remote approvals are on. */
const APPROVALS_FLAG = path.join(BASE_DIR, 'remote-approvals.flag');
const FLAG_MAX_AGE_MS = 90_000;
/** If no VS Code window takes the request within this time, let Claude Code ask as usual. */
const CLAIM_WAIT_MS = 2_000;
/** Claude Code cancels this hook at its own timeout (600 s); stop a little before. */
const MAX_WAIT_MS = 590_000;
const POLL_MS = 150;
const MAX_TOOL_INPUT_CHARS = 50_000;

let raw = '';
let done = false;

function approvalsActive() {
  try {
    return Date.now() - fs.statSync(APPROVALS_FLAG).mtimeMs < FLAG_MAX_AGE_MS;
  } catch {
    return false;
  }
}

function compactToolInput(input) {
  if (!input || typeof input !== 'object') return undefined;
  const json = JSON.stringify(input);
  if (json.length <= MAX_TOOL_INPUT_CHARS) return input;
  const small = { truncated: true };
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'description']) {
    if (typeof input[k] === 'string') small[k] = input[k].slice(0, 2000);
  }
  return small;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function waitForDecision(requestId) {
  const responseFile = path.join(RESPONSES_DIR, `${requestId}.json`);
  const pendingFile = path.join(RESPONSES_DIR, `${requestId}.pending`);
  const start = Date.now();
  const cleanup = () => {
    fs.rmSync(responseFile, { force: true });
    fs.rmSync(pendingFile, { force: true });
  };
  const tick = () => {
    const response = readJson(responseFile);
    if (response) {
      cleanup();
      if (response.behavior === 'allow' || response.behavior === 'deny') {
        const decision = { behavior: response.behavior };
        // Answers to a question (AskUserQuestion) travel as the tool's new input.
        if (response.behavior === 'allow' && response.updatedInput && typeof response.updatedInput === 'object') {
          decision.updatedInput = response.updatedInput;
        }
        if (response.behavior === 'deny') decision.message = String(response.message || 'Denied from the paired phone.');
        process.stdout.write(
          JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }),
          () => process.exit(0),
        );
        return;
      }
      process.exit(0); // "pass": let Claude Code ask as usual.
    }
    const now = Date.now();
    const pending = readJson(pendingFile);
    const expiresAt = pending && typeof pending.expiresAt === 'number' ? pending.expiresAt : 0;
    if ((!pending && now - start > CLAIM_WAIT_MS) || (pending && now > expiresAt) || now - start > MAX_WAIT_MS) {
      cleanup();
      process.exit(0);
    }
    setTimeout(tick, POLL_MS);
  };
  tick();
}

const finish = () => {
  if (done) return;
  done = true;
  let requestId;
  try {
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const hookEvent = payload.hook_event_name || process.argv[2] || 'unknown';
    // Sessions driven from the phone (Agent SDK) get their approvals through canUseTool instead.
    const awaitDecision = hookEvent === 'PermissionRequest' && !process.env.CLAUDE_REMOTE_SDK && approvalsActive();
    const timestamp = Date.now();
    const name = `${timestamp}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const event = {
      hookEvent,
      notificationType: payload.notification_type,
      toolName: payload.tool_name,
      cwd: payload.cwd || process.cwd(),
      sessionId: payload.session_id,
      timestamp,
    };
    if (awaitDecision) {
      requestId = name;
      Object.assign(event, { requestId, hookPid: process.pid, toolInput: compactToolInput(payload.tool_input) });
      fs.mkdirSync(RESPONSES_DIR, { recursive: true });
    }
    fs.mkdirSync(EVENTS_DIR, { recursive: true });
    const tmp = path.join(EVENTS_DIR, `${name}.tmp`);
    // Write then rename so the watcher never sees a half-written file.
    fs.writeFileSync(tmp, JSON.stringify(event));
    fs.renameSync(tmp, path.join(EVENTS_DIR, `${name}.json`));
  } catch {
    // Swallow everything: a notifier must never break Claude.
    process.exit(0);
  }
  if (requestId) {
    waitForDecision(requestId);
  } else {
    process.exit(0);
  }
};

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (raw += chunk));
process.stdin.on('end', finish);
setTimeout(finish, 2000).unref();
