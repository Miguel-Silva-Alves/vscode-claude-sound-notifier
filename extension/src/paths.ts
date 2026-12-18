import * as os from 'os';
import * as path from 'path';

export const CLAUDE_DIR = path.join(os.homedir(), '.claude');
export const CLAUDE_SETTINGS_PATH = path.join(CLAUDE_DIR, 'settings.json');

/** Stable location for our files, independent of the extension's install folder (which changes per version). */
export const NOTIFIER_DIR = path.join(CLAUDE_DIR, 'claude-sound-notifier');
export const EVENTS_DIR = path.join(NOTIFIER_DIR, 'events');
export const HOOK_SCRIPT_PATH = path.join(NOTIFIER_DIR, 'hook.js');

/** Where Claude Code keeps session transcripts, one folder per project. */
export const CLAUDE_PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
/** Keys, room and paired phones for remote access. */
export const REMOTE_IDENTITY_PATH = path.join(NOTIFIER_DIR, 'remote.json');
/** Response files the hook waits on when a phone answers a permission request. */
export const RESPONSES_DIR = path.join(NOTIFIER_DIR, 'responses');
/** Touched while remote approvals are active, so the hook knows whether to wait for a phone. */
export const APPROVALS_FLAG_PATH = path.join(NOTIFIER_DIR, 'remote-approvals.flag');
