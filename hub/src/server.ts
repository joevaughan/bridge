import { startApp } from './app';
import { storeMaxFromEnv } from './review';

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

// Increment 1.2 (docs/PHASE1.md section 5). Sign-in mode is on when OIDC_ISSUER is set.
const hostTokens = process.env.BRIDGE_HOST_TOKENS || undefined;
const requireToken = process.env.BRIDGE_REQUIRE_TOKEN === '1';
const signin = {
  PUBLIC_URL: process.env.PUBLIC_URL,
  OIDC_ISSUER: process.env.OIDC_ISSUER,
  OIDC_CLIENT_ID: process.env.OIDC_CLIENT_ID,
  OIDC_CLIENT_SECRET: process.env.OIDC_CLIENT_SECRET,
  OIDC_ALLOWED_USERS: process.env.OIDC_ALLOWED_USERS,
  OIDC_ALLOWED_GROUPS: process.env.OIDC_ALLOWED_GROUPS,
};
const signinOn = (process.env.OIDC_ISSUER ?? '').trim() !== '';
// 3.2 (docs/PHASE3.md 10.3): the cap on the review audio store.
const storeMax = storeMaxFromEnv(process.env.REVIEW_STORE_MAX_GB);
if (storeMax.error) console.log(`config: ${storeMax.error}`);

startApp({ port, dataDir, token, readToken, allowBackdate, uiDir: process.env.UI_DIR || undefined, registry, hostTokens, requireToken, signin, reviewStoreMax: storeMax.bytes, controller: {
  BRIDGE_CONTROLLER_TOKEN: process.env.BRIDGE_CONTROLLER_TOKEN,
  BRIDGE_CONTROLLER_HOST: process.env.BRIDGE_CONTROLLER_HOST,
  BRIDGE_CONTROLLER_LAUNCHES_PER_HOUR: process.env.BRIDGE_CONTROLLER_LAUNCHES_PER_HOUR,
  BRIDGE_CONTROLLER_PROMPTS_PER_HOUR: process.env.BRIDGE_CONTROLLER_PROMPTS_PER_HOUR,
  BRIDGE_CONTROLLER_ANSWERS_PER_HOUR: process.env.BRIDGE_CONTROLLER_ANSWERS_PER_HOUR,
  BRIDGE_CONTROLLER_OPEN_SESSIONS: process.env.BRIDGE_CONTROLLER_OPEN_SESSIONS,
} })
  .then((app) => {
    // Unchanged from 1.1 when none of the 1.2 settings is present.
    const intake = hostTokens ? (token ? 'host+shared' : 'host') : token ? 'on' : 'off';
    const extra = signinOn || hostTokens ? ` signin=${signinOn ? 'on' : 'off'}` : '';
    console.log(
      `bridge hub listening on :${app.port} data=${dataDir} intake-auth=${intake} read-auth=${signinOn ? 'signin' : readToken ? 'on' : 'off'}${extra} registry=${registrySource}`,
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
