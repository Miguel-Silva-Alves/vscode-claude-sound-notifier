import * as QRCode from 'qrcode';
import * as vscode from 'vscode';

/** Shows the pairing QR code; closes itself once a phone has paired or the code expires. */
export class PairingPanel {
  private static current?: PairingPanel;
  private readonly panel: vscode.WebviewPanel;
  private expiryTimer?: NodeJS.Timeout;

  static async show(link: string, expires: number, onClose: () => void): Promise<PairingPanel> {
    PairingPanel.current?.dispose();
    const panel = new PairingPanel(onClose);
    await panel.render(link, expires);
    PairingPanel.current = panel;
    return panel;
  }

  static close(): void {
    PairingPanel.current?.dispose();
  }

  private constructor(private readonly onClose: () => void) {
    this.panel = vscode.window.createWebviewPanel('claudeRemotePairing', 'Pair your phone', vscode.ViewColumn.Active, {
      enableScripts: true,
    });
    this.panel.onDidDispose(() => {
      clearTimeout(this.expiryTimer);
      if (PairingPanel.current === this) {
        PairingPanel.current = undefined;
      }
      this.onClose();
    });
  }

  dispose(): void {
    this.panel.dispose();
  }

  private async render(link: string, expires: number): Promise<void> {
    const svg = await QRCode.toString(link, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
    const nonce = Math.random().toString(36).slice(2);
    this.panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); display: flex; flex-direction: column; align-items: center; padding: 24px; }
  .qr { background: #fff; padding: 12px; border-radius: 12px; width: 300px; height: 300px; }
  .qr svg { width: 100%; height: 100%; }
  ol { max-width: 420px; line-height: 1.6; }
  .muted { color: var(--vscode-descriptionForeground); font-size: 12px; }
  code { word-break: break-all; font-size: 11px; }
</style>
</head>
<body>
  <h2>Pair your phone</h2>
  <div class="qr">${svg}</div>
  <ol>
    <li>Scan this code with your phone's camera.</li>
    <li>Open the link; the app pairs automatically.</li>
    <li>Optional: use <b>Add to Home Screen</b> to install the app and get notifications.</li>
  </ol>
  <p class="muted">The code works once and expires in <span id="left"></span>. Your conversation is end-to-end encrypted: the relay can't read it.</p>
  <details class="muted"><summary>Can't scan? Open this link on the phone</summary><code>${escapeHtml(link)}</code></details>
  <script nonce="${nonce}">
    const expires = ${expires};
    const el = document.getElementById('left');
    const tick = () => {
      const s = Math.max(0, Math.round((expires - Date.now()) / 1000));
      el.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    };
    tick();
    setInterval(tick, 1000);
  </script>
</body>
</html>`;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => this.dispose(), Math.max(0, expires - Date.now()));
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
