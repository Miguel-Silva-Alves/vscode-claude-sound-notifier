import { webcrypto } from 'crypto';

// The shared protocol uses the WebCrypto global; older Node versions (VS Code < 1.90) only expose it on the module.
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}
