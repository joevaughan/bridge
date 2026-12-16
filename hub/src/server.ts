import { startApp } from './app';

const port = Number(process.env.PORT) || 8700;
const dataDir = process.env.DATA_DIR || '/data';
const token = process.env.BRIDGE_TOKEN || undefined;
const readToken = process.env.BRIDGE_READ_TOKEN || undefined;

const allowBackdate = process.env.BRIDGE_ALLOW_BACKDATE === '1';

const registry = {
  file: process.env.REGISTRY_FILE || undefined,
  repo: process.env.REGISTRY_REPO || undefined,
  token: process.env.REGISTRY_TOKEN || undefined,
  ref: process.env.REGISTRY_REF || undefined,
  path: process.env.REGISTRY_PATH || undefined,
};
const registrySource = registry.file ? 'file' : registry.repo ? 'github' : 'none';

startApp({ port, dataDir, token, readToken, allowBackdate, uiDir: process.env.UI_DIR || undefined, registry })
  .then((app) => {
    console.log(
      `bridge hub listening on :${app.port} data=${dataDir} intake-auth=${token ? 'on' : 'off'} read-auth=${readToken ? 'on' : 'off'} registry=${registrySource}`,
    );
    let stopping = false;
    const stop = (sig: string) => {
      if (stopping) return;
      stopping = true;
      console.log(`${sig} received, shutting down`);
      const force = setTimeout(() => process.exit(1), 5000);
      force.unref();
      app.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('SIGINT', () => stop('SIGINT'));
  })
  .catch((e: Error) => {
    console.error(`failed to start: ${e.message}`);
    process.exit(1);
  });
