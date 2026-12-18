// Writes resources/agent-sdk.json: the exact npm packages (with integrity hashes) that the extension
// downloads on first use to run sessions from the phone. The Agent SDK is not redistributed in the
// extension; users get it straight from the npm registry. Versions come from the repo's lockfile.
'use strict';
const fs = require('fs');
const path = require('path');

const lock = require(path.join(__dirname, '..', '..', 'package-lock.json')).packages;
// zod is the SDK's only runtime import outside Node built-ins (checked against sdk.mjs).
const NAMES = ['@anthropic-ai/claude-agent-sdk', 'zod'];

const packages = NAMES.map((name) => {
  const entry = lock[`node_modules/${name}`];
  if (!entry || !entry.resolved || !entry.integrity) {
    throw new Error(`${name} is missing from package-lock.json; run npm install`);
  }
  if (!entry.integrity.startsWith('sha512-')) {
    throw new Error(`${name} has no sha512 integrity`);
  }
  return { name, version: entry.version, resolved: entry.resolved, integrity: entry.integrity };
});

const out = path.join(__dirname, '..', 'resources', 'agent-sdk.json');
fs.writeFileSync(out, JSON.stringify({ packages }, null, 2) + '\n');
console.log(`Wrote ${path.relative(process.cwd(), out)}: ${packages.map((p) => `${p.name}@${p.version}`).join(', ')}`);
