#!/usr/bin/env node
// A test OpenID provider for running sign-in by hand or with a headless browser
// against http://localhost (docs/PHASE1.md section 10). It is the provider the
// tests use (src/oidc-provider.ts), so build first: `npm run build`.
//
// One fixed user, approved at once (no login form). NEVER expose it beyond localhost.
//
//   node scripts/dev-oidc.mjs [--port 9400] [--username joe] [--hub http://localhost:8700]
//                             [--email joe@example.test] [--groups bridge-users]
//
// It prints the settings to start the hub with.
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'oidc-provider.js');
if (!fs.existsSync(built)) {
  console.error('dist/oidc-provider.js is missing: run `npm run build` first.');
  process.exit(1);
}
const { startProvider } = createRequire(import.meta.url)(built);

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '9400' },
    username: { type: 'string', default: 'joe' },
    name: { type: 'string', default: 'Joe (dev)' },
    email: { type: 'string', default: '' },
    groups: { type: 'string', default: 'bridge-users' },
    hub: { type: 'string', default: 'http://localhost:8700' },
    'client-id': { type: 'string', default: 'bridge-dev' },
    'client-secret': { type: 'string', default: 'dev-only-client-secret-not-for-production' },
    'issuer-path': { type: 'string', default: '/application/o/bridge/' },
  },
});

const hub = values.hub.replace(/\/+$/, '');
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('--port must be a port number');
  process.exit(1);
}

const provider = await startProvider({
  port,
  host: '127.0.0.1',
  publicHost: '127.0.0.1',
  issuerPath: values['issuer-path'],
  clientId: values['client-id'],
  clientSecret: values['client-secret'],
  redirectUris: [`${hub}/auth/callback`],
  user: {
    sub: `dev-${values.username}`,
    preferred_username: values.username,
    name: values.name,
    email: values.email || `${values.username}@example.test`,
    email_verified: true,
    groups: values.groups.split(',').map((g) => g.trim()).filter(Boolean),
  },
  log: (l) => console.log(l),
});

console.log(`dev-oidc: issuer ${provider.issuer} (user ${values.username}, pid ${process.pid})`);
console.log('Start the hub with:');
console.log(`  PUBLIC_URL=${hub} \\`);
console.log(`  OIDC_ISSUER=${provider.issuer} \\`);
console.log(`  OIDC_CLIENT_ID=${values['client-id']} \\`);
console.log(`  OIDC_CLIENT_SECRET=${values['client-secret']} \\`);
console.log(`  OIDC_ALLOWED_USERS=${values.username} \\`);
console.log('  DATA_DIR=/tmp/bridge-signin npm start');
console.log(`Then open ${hub}/ in a browser.`);

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  provider.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
