import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { PermissionMode, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { randomId } from '../../../protocol/index';
import type { Approval, ApprovalQuestion } from '../../../protocol/index';
import type { ClaudeHookEvent } from '../eventWatcher';
import { APPROVALS_FLAG_PATH, NOTIFIER_DIR } from '../paths';
import { readDevices, removeAllDevices } from './identity';
import { AgentSessions } from './agentSessions';
import { findClaudeExecutable } from './claudeExecutable';
import { PairingPanel } from './pairingPanel';
import { loadAgentSdk, readManifest } from './sdkInstaller';
import { RemoteClient, writeHookResponse } from './remoteClient';
import { describeToolInput } from './sessions';

const FLAG_REFRESH_MS = 30_000;
const MAX_APPROVAL_INPUT = 3000;

/** The choices of an AskUserQuestion call, checked and trimmed for the phone; undefined for other tools. */
function questionsOf(toolName: string, input: Record<string, unknown>): ApprovalQuestion[] | undefined {
  if (toolName !== 'AskUserQuestion' || !Array.isArray(input.questions)) {
    return undefined;
  }
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const questions = (input.questions as unknown[]).slice(0, 4).flatMap((raw) => {
    const q = raw as Record<string, unknown>;
    const question = str(q?.question, 500);
    const options = (Array.isArray(q?.options) ? (q.options as unknown[]) : [])
      .slice(0, 6)
      .map((o) => ({ label: str((o as Record<string, unknown>)?.label, 120), description: str((o as Record<string, unknown>)?.description, 300) }))
      .filter((o) => o.label);
    return question ? [{ question, header: str(q.header, 40), options, multiSelect: q.multiSelect === true }] : [];
  });
  return questions.length > 0 ? questions : undefined;
}

const CONFIG_SECTION = 'claudeSoundNotifier.remote';

/** Owns the relay connection: starts it when a relay is configured and a phone is paired (or pairing). */
export class RemoteManager implements vscode.Disposable {
  private client?: RemoteClient;
  private readonly statusBar: vscode.StatusBarItem;
  private readonly output: vscode.OutputChannel;
  private readonly disposables: vscode.Disposable[] = [];
  private flagTimer?: NodeJS.Timeout;
  private agents?: AgentSessions;
  /** Sessions whose "continued from your phone" notice was already shown. */
  private readonly warnedSessions = new Set<string>();

  constructor(
    private readonly getScope: () => string,
    private readonly extensionPath: string,
  ) {
    this.output = vscode.window.createOutputChannel('Claude Remote');
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    this.statusBar.command = 'claudeSoundNotifier.remote.menu';
    this.disposables.push(
      this.output,
      this.statusBar,
      vscode.commands.registerCommand('claudeSoundNotifier.remote.pair', () => this.pair()),
      vscode.commands.registerCommand('claudeSoundNotifier.remote.unpairAll', () => this.unpairAll()),
      vscode.commands.registerCommand('claudeSoundNotifier.remote.menu', () => this.menu()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(CONFIG_SECTION)) {
          this.restart();
        }
      }),
    );
  }

  /** Connects on startup if this machine already has a paired phone. */
  async init(): Promise<void> {
    if (this.relayUrl() && readDevices().length > 0) {
      await this.ensureClient();
    }
    if (!this.flagTimer) {
      this.flagTimer = setInterval(() => this.refreshApprovalsFlag(), FLAG_REFRESH_MS);
    }
    this.refreshApprovalsFlag();
    this.render();
  }

  /** Handles a hook event this window claimed: forwards it, and routes permission requests to the phone. */
  handleHookEvent(event: ClaudeHookEvent, kind: 'permission' | 'done' | 'idle'): void {
    const project = path.basename(event.cwd);
    const push = !vscode.window.state.focused || this.config().get<boolean>('pushWhenFocused', false);
    if (event.requestId) {
      this.routeApproval(event, event.requestId, project, push);
    }
    if (event.sessionId && this.agents?.stateOf(event.sessionId)) {
      // A session sent from the phone: its approvals and its end are reported by AgentSessions.
      return;
    }
    this.client?.notify({ type: 'event', kind, sessionId: event.sessionId, project, toolName: event.toolName }, push);
  }

  private routeApproval(event: ClaudeHookEvent, requestId: string, project: string, push: boolean): void {
    const client = this.client;
    if (!client || !this.approvalsEnabled() || !client.canApprove || !client.hasReachableDevice) {
      // Nobody can answer from a phone: release the hook at once.
      try {
        writeHookResponse(requestId, { behavior: 'pass' });
      } catch {
        // The hook gives up on its own after a couple of seconds.
      }
      return;
    }
    const toolName = event.toolName ?? 'a tool';
    let input = describeToolInput(toolName, event.toolInput ?? {});
    if (input.length > MAX_APPROVAL_INPUT) {
      input = `${input.slice(0, MAX_APPROVAL_INPUT)}\n… (truncated)`;
    }
    const timeoutSec = Math.max(30, Math.min(590, this.config().get<number>('approvalTimeout', 300)));
    const approval: Approval = {
      requestId,
      sessionId: event.sessionId,
      project,
      toolName,
      input,
      expiresAt: Date.now() + timeoutSec * 1000,
      questions: questionsOf(toolName, event.toolInput ?? {}),
    };
    client.requestApproval(approval, event.hookPid, push, event.toolInput);
    this.log(`Sent approval request for ${toolName} (${project}) to the phone.`);
  }

  private approvalsEnabled(): boolean {
    return this.config().get<boolean>('approvals', true);
  }

  /** The hook only waits for a phone while this flag is fresh. */
  private refreshApprovalsFlag(): void {
    const active = !!this.client && this.approvalsEnabled() && readDevices().length > 0;
    try {
      if (active) {
        fs.mkdirSync(NOTIFIER_DIR, { recursive: true });
        const now = new Date();
        try {
          fs.utimesSync(APPROVALS_FLAG_PATH, now, now);
        } catch {
          fs.writeFileSync(APPROVALS_FLAG_PATH, '');
        }
      } else if (!this.approvalsEnabled()) {
        fs.rmSync(APPROVALS_FLAG_PATH, { force: true });
      }
    } catch {
      // Best effort.
    }
  }

  /** Sessions driven from the phone; created on first use. */
  private agentSessions(): AgentSessions | undefined {
    if (!this.config().get<boolean>('allowPrompts', true)) {
      return undefined;
    }
    if (!this.agents) {
      this.agents = new AgentSessions({
        loadSdk: async () =>
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: 'Claude Remote: loading the Claude Agent SDK…' },
            () => loadAgentSdk(readManifest(this.extensionPath), (m) => this.log(m)),
          ),
        executable: () => {
          const exe = findClaudeExecutable(this.config().get<string>('claudePath', ''));
          if (exe) this.log(`Using Claude Code at ${exe}`);
          return exe;
        },
        permissionMode: () => (this.config().get<string>('permissionMode', '') || undefined) as PermissionMode | undefined,
        approve: (sessionId, cwd, toolName, input, signal) => this.approveFromPhone(sessionId, cwd, toolName, input, signal),
        onState: (sessionId, state, previous, session, error) => {
          this.log(`Phone session ${sessionId.slice(0, 8)}: ${state}${error ? ` (${error})` : ''}`);
          this.client?.broadcastLive(sessionId, state, error);
          if (state === 'running' && previous === 'starting' && session.resumed) {
            this.tellPanelIsStale(sessionId);
          }
          // Reported here rather than from the Stop hook: the hook does not know the phone is driving.
          // Always push: whoever is driving this session is away from the computer.
          if (state === 'idle' && (previous === 'running' || previous === 'requires_action')) {
            this.client?.notify({ type: 'event', kind: 'done', sessionId, project: path.basename(session.cwd) || 'Claude' }, true);
          }
        },
        log: (m) => this.log(m),
      });
    }
    return this.agents;
  }

  /**
   * The phone runs its own Claude process on the session; a VS Code tab already showing that session
   * does not reload its transcript, and typing there would fork the conversation. Say so, once per session.
   */
  private tellPanelIsStale(sessionId: string): void {
    if (this.warnedSessions.has(sessionId)) {
      return;
    }
    this.warnedSessions.add(sessionId);
    const open = 'Open session';
    void vscode.window
      .showInformationMessage(
        'Claude Remote: a session is being continued from your phone. If its tab is open here, it will not show the new messages: close the tab and open the session again, and do not type in it meanwhile.',
        open,
      )
      .then(async (choice) => {
        if (choice !== open) {
          return;
        }
        try {
          // Not a documented API of the Claude Code extension: it opens (or reveals) a session by id.
          await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId);
        } catch (err) {
          this.log(`Could not open the session in Claude Code: ${(err as Error).message}`);
          void vscode.window.showWarningMessage('Could not open the session: use Session History in the Claude Code panel.');
        }
      });
  }

  private async approveFromPhone(
    sessionId: string | undefined,
    cwd: string,
    toolName: string,
    toolInput: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<PermissionResult> {
    const client = this.client;
    if (!client) {
      return { behavior: 'deny', message: 'The phone is not connected, so nobody could approve this.' };
    }
    let input = describeToolInput(toolName, toolInput);
    if (input.length > MAX_APPROVAL_INPUT) {
      input = `${input.slice(0, MAX_APPROVAL_INPUT)}\n… (truncated)`;
    }
    const timeoutSec = Math.max(30, Math.min(590, this.config().get<number>('approvalTimeout', 300)));
    const approval: Approval = {
      requestId: randomId(12),
      sessionId,
      project: path.basename(cwd) || 'Claude',
      toolName,
      input,
      expiresAt: Date.now() + timeoutSec * 1000,
      questions: questionsOf(toolName, toolInput),
    };
    // A phone-driven session has nobody at the computer to answer: always push.
    const decision = await client.askApproval(approval, true, signal, toolInput);
    if (decision?.behavior === 'allow') {
      return decision.updatedInput ? { behavior: 'allow', updatedInput: decision.updatedInput } : { behavior: 'allow' };
    }
    const denied = approval.questions ? 'The user dismissed the question from their phone.' : 'The user denied this from their phone.';
    return {
      behavior: 'deny',
      message: decision ? denied : 'Nobody answered this permission request from the phone in time.',
    };
  }

  dispose(): void {
    this.agents?.dispose();
    clearInterval(this.flagTimer);
    this.client?.dispose();
    this.disposables.forEach((d) => d.dispose());
  }

  private config() {
    return vscode.workspace.getConfiguration(CONFIG_SECTION);
  }

  private relayUrl(): string {
    return this.config().get<string>('relayUrl', '').trim();
  }

  private log(message: string): void {
    this.output.appendLine(`[${new Date().toLocaleTimeString()}] ${message}`);
  }

  private async ensureClient(): Promise<RemoteClient> {
    if (this.client) {
      return this.client;
    }
    const client = new RemoteClient({
      relayUrl: this.relayUrl(),
      token: this.config().get<string>('relayToken', '').trim() || undefined,
      windowName: `${os.hostname()} · ${vscode.workspace.name ?? 'VS Code'}`,
      roots: () =>
        this.getScope() === 'all' ? undefined : (vscode.workspace.workspaceFolders ?? []).map((f) => path.resolve(f.uri.fsPath)),
      folders: () => (vscode.workspace.workspaceFolders ?? []).map((f) => path.resolve(f.uri.fsPath)),
      prompts: () => this.agentSessions(),
      log: (m) => this.log(m),
    });
    client.on('status', (s) => {
      this.log(`Relay ${s}`);
      this.render();
    });
    client.on('devices', () => this.render());
    client.on('paired', (device: { name: string }) => {
      PairingPanel.close();
      this.refreshApprovalsFlag();
      vscode.window.showInformationMessage(`Paired with ${device.name}.`);
    });
    client.on('decided', (e: { approval: Approval; behavior: 'allow' | 'deny'; deviceName: string }) => {
      const verb = e.behavior === 'allow' ? 'Allowed' : 'Denied';
      this.log(`${verb} ${e.approval.toolName} from ${e.deviceName}.`);
      vscode.window.setStatusBarMessage(`$(device-mobile) ${verb} ${e.approval.toolName} from ${e.deviceName}`, 8_000);
    });
    this.client = client;
    await client.start();
    return client;
  }

  private restart(): void {
    this.client?.dispose();
    this.client = undefined;
    void this.init();
  }

  private async pair(): Promise<void> {
    if (!this.relayUrl()) {
      const url = await vscode.window.showInputBox({
        title: 'Relay server URL',
        prompt: 'The https:// address of your Claude Remote relay (it also serves the phone app).',
        placeHolder: 'https://relay.example.com',
        ignoreFocusOut: true,
        validateInput: (v) => (/^https?:\/\/[^\s]+$/.test(v.trim()) ? undefined : 'Enter an http(s):// URL'),
      });
      if (!url) {
        return;
      }
      await this.config().update('relayUrl', url.trim(), vscode.ConfigurationTarget.Global);
    }
    if (this.relayUrl().startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(this.relayUrl())) {
      vscode.window.showWarningMessage(
        'The relay URL is plain http://. Phones only allow the app\'s encryption on https:// pages, so pairing will fail. Put the relay behind HTTPS (e.g. Caddy or a tunnel).',
      );
    }
    try {
      const client = await this.ensureClient();
      const { link, expires } = client.startPairing();
      this.log('Pairing started.');
      await PairingPanel.show(link, expires, () => client.cancelPairing());
    } catch (err) {
      vscode.window.showErrorMessage(`Could not start pairing: ${(err as Error).message}`);
    }
  }

  private async unpairAll(): Promise<void> {
    const count = readDevices().length;
    const choice = await vscode.window.showWarningMessage(
      `Unpair ${count} device(s)? They will need to scan a new QR code.`,
      { modal: true },
      'Unpair',
    );
    if (choice !== 'Unpair') {
      return;
    }
    removeAllDevices();
    this.restart();
    vscode.window.showInformationMessage('All devices unpaired. Reload other VS Code windows to apply it there too.');
  }

  private async menu(): Promise<void> {
    const items = [
      { label: '$(device-mobile) Pair a phone', id: 'pair' },
      { label: '$(output) Show log', id: 'log' },
      { label: '$(gear) Settings', id: 'settings' },
      { label: '$(trash) Unpair all devices', id: 'unpair' },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: 'Claude Remote' });
    switch (pick?.id) {
      case 'pair':
        return this.pair();
      case 'log':
        return this.output.show();
      case 'settings':
        await vscode.commands.executeCommand('workbench.action.openSettings', CONFIG_SECTION);
        return;
      case 'unpair':
        return this.unpairAll();
    }
  }

  private render(): void {
    const client = this.client;
    if (!client) {
      this.statusBar.hide();
      return;
    }
    const online = client.onlineCount;
    const icon = client.status === 'online' ? (online > 0 ? '$(device-mobile)' : '$(broadcast)') : '$(debug-disconnect)';
    this.statusBar.text = online > 0 ? `${icon} ${online}` : icon;
    this.statusBar.tooltip =
      client.status === 'online'
        ? `Claude Remote: connected to relay, ${online} phone(s) online, ${client.deviceCount} paired`
        : `Claude Remote: ${client.status}`;
    this.statusBar.show();
  }
}
