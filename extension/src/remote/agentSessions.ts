import type * as AgentSdk from '@anthropic-ai/claude-agent-sdk';
import type { PermissionMode, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { LiveState } from '../../../protocol/index';

/** A live process is closed after this long without activity; the next prompt resumes it again. */
const IDLE_CLOSE_MS = 15 * 60_000;
const START_TIMEOUT_MS = 90_000;

export interface AgentSessionsOptions {
  /** Loads the Agent SDK (downloaded from npm on first use, see sdkInstaller). */
  loadSdk: () => Promise<typeof AgentSdk>;
  /** Path of the Claude Code executable, or undefined if none was found. */
  executable: () => string | undefined;
  /** Undefined: Claude Code picks it from its settings. */
  permissionMode: () => PermissionMode | undefined;
  /** Asks the phone; resolves with Claude's permission result. */
  approve: (sessionId: string | undefined, cwd: string, toolName: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<PermissionResult>;
  /** `previous` is the state before this change; `resumed` is false for sessions the phone started. */
  onState: (sessionId: string, state: LiveState, previous: LiveState, session: { cwd: string; resumed: boolean }, error?: string) => void;
  log: (message: string) => void;
}

/** An async iterable we can keep pushing user messages into: the SDK's streaming input mode. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private waiting?: (r: IteratorResult<SDKUserMessage>) => void;
  private ended = false;

  push(text: string): void {
    const item: SDKUserMessage = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = undefined;
      w({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  end(): void {
    this.ended = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) {
          return Promise.resolve({ value: item, done: false });
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

interface LiveSession {
  sessionId?: string;
  q: Query;
  input: InputQueue;
  state: LiveState;
  cwd: string;
  resumed: boolean;
  idleTimer?: NodeJS.Timeout;
}

/**
 * Sessions driven from the phone. Each one is a Claude Code process started through the Agent SDK,
 * resuming the session by id, so its turns land in the same transcript the VS Code panel uses.
 */
export class AgentSessions {
  private readonly live = new Map<string, LiveSession>();

  constructor(private readonly options: AgentSessionsOptions) {}

  stateOf(sessionId: string): LiveState | undefined {
    return this.live.get(sessionId)?.state;
  }

  /** Sends a message; resolves with the session id once Claude Code has taken it. */
  async prompt(text: string, target: { sessionId?: string; cwd: string }): Promise<string> {
    const existing = target.sessionId ? this.live.get(target.sessionId) : undefined;
    if (existing) {
      existing.input.push(text);
      this.setState(existing, 'running');
      return existing.sessionId!;
    }
    const executable = this.options.executable();
    if (!executable) {
      throw new Error(
        'Claude Code was not found on the computer. Install the Claude Code extension or CLI, or set claudeSoundNotifier.remote.claudePath.',
      );
    }
    const { query } = await this.options.loadSdk();
    const input = new InputQueue();
    input.push(text);
    const entry: LiveSession = { sessionId: target.sessionId, input, state: 'starting', cwd: target.cwd, resumed: !!target.sessionId, q: undefined as unknown as Query };
    entry.q = query({
      prompt: input,
      options: {
        resume: target.sessionId,
        cwd: target.cwd,
        pathToClaudeCodeExecutable: executable,
        permissionMode: this.options.permissionMode(),
        canUseTool: (toolName, toolInput, { signal }) => this.options.approve(entry.sessionId, target.cwd, toolName, toolInput, signal),
        // The hook sees this variable and leaves approvals to canUseTool (no duplicate cards on the phone).
        env: { ...process.env, CLAUDE_REMOTE_SDK: '1', CLAUDE_AGENT_SDK_CLIENT_APP: 'claude-remote' },
        stderr: (data) => this.options.log(`claude: ${data.trim()}`),
      },
    });
    if (target.sessionId) {
      this.live.set(target.sessionId, entry);
      this.setState(entry, 'starting');
    }

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Claude Code did not start in time.'));
          this.close(entry, 'Claude Code did not start in time.');
        }
      }, START_TIMEOUT_MS);
      const started = (id: string) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(id);
        }
      };
      void (async () => {
        try {
          for await (const message of entry.q) {
            this.handleMessage(entry, message, started);
          }
          this.close(entry);
        } catch (err) {
          const msg = (err as Error).message;
          this.options.log(`Session ${entry.sessionId ?? '(new)'} ended with an error: ${msg}`);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
          this.close(entry, msg);
        }
      })();
    });
  }

  async interrupt(sessionId: string): Promise<void> {
    const entry = this.live.get(sessionId);
    if (entry) {
      await entry.q.interrupt();
    }
  }

  dispose(): void {
    for (const entry of [...this.live.values()]) {
      this.close(entry);
    }
  }

  private handleMessage(entry: LiveSession, message: SDKMessage, started: (id: string) => void): void {
    if (message.type === 'system' && message.subtype === 'init') {
      if (!entry.sessionId || entry.sessionId !== message.session_id) {
        if (entry.sessionId) {
          this.live.delete(entry.sessionId);
        }
        entry.sessionId = message.session_id;
        this.live.set(message.session_id, entry);
      }
      this.setState(entry, 'running');
      started(message.session_id);
    } else if (message.type === 'system' && message.subtype === 'session_state_changed') {
      this.setState(entry, message.state);
    } else if (message.type === 'result') {
      this.setState(entry, 'idle');
    }
  }

  private setState(entry: LiveSession, state: LiveState, error?: string): void {
    clearTimeout(entry.idleTimer);
    if (state === 'idle') {
      entry.idleTimer = setTimeout(() => this.close(entry), IDLE_CLOSE_MS);
    }
    if (entry.state === state && !error) {
      return;
    }
    const previous = entry.state;
    entry.state = state;
    if (entry.sessionId) {
      this.options.onState(entry.sessionId, state, previous, { cwd: entry.cwd, resumed: entry.resumed }, error);
    }
  }

  private close(entry: LiveSession, error?: string): void {
    if (entry.state === 'closed') {
      return;
    }
    clearTimeout(entry.idleTimer);
    entry.input.end();
    try {
      entry.q.close();
    } catch {
      // Already gone.
    }
    this.setState(entry, 'closed', error);
    if (entry.sessionId && this.live.get(entry.sessionId) === entry) {
      this.live.delete(entry.sessionId);
    }
  }
}
