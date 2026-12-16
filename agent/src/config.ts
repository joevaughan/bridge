import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Allow {
  transcripts: boolean;
  terminals: boolean;
  keys: boolean;
}

export interface Config {
  url: string; // as written, validated
  host: string;
  tokenFile: string; // absolute, ~ expanded
  allow: Allow;
}

export class ConfigError extends Error {}

export function defaultConfigPath(): string {
  return path.join(os.homedir(), ".config", "bridge-agent", "config.json");
}

export function expandHome(p: string, platform: string = process.platform): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || (platform === "win32" && p.startsWith("~\\"))) return path.join(os.homedir(), p.slice(2));
  return p;
}

const TOP_KEYS = new Set(["url", "host", "token_file", "allow"]);
const ALLOW_KEYS = new Set(["transcripts", "terminals", "keys"]);
export const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** Section 11.1: wss://, or ws:// to localhost / 127.0.0.1 only. */
export function checkUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw === "") throw new ConfigError("url is missing");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError("url is not a valid URL");
  }
  if (u.username || u.password) throw new ConfigError("url must not contain credentials");
  if (u.search || u.hash) throw new ConfigError("url must not contain a query or fragment");
  if (u.protocol === "wss:") return raw;
  if (u.protocol === "ws:") {
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return raw;
    throw new ConfigError("url: plain ws:// is only allowed to localhost or 127.0.0.1; use wss://");
  }
  throw new ConfigError("url must start with wss:// (or ws:// for localhost)");
}

/** Spaces that look like indentation but that JSON does not accept as whitespace. */
const ODD_SPACES = /[\u00A0\u1680\u2000-\u200B\u202F\u205F\u3000\uFEFF]/;

export function parseConfig(text: string): Config {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    // The parser's message carries a position, never file content. The config holds no secrets.
    const where = e instanceof Error ? e.message.replace(/\s+/g, " ").slice(0, 160) : "";
    const odd = ODD_SPACES.test(text)
      ? " The file contains non-breaking or other unusual spaces, which usually arrive with pasted indentation: write the config again on a single line."
      : "";
    throw new ConfigError(`config is not valid JSON${where ? ` (${where})` : ""}.${odd}`);
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new ConfigError("config must be a JSON object");
  const o = obj as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!TOP_KEYS.has(k)) throw new ConfigError(`unknown config key "${k}"`);
  const url = checkUrl(o.url);
  if (typeof o.host !== "string" || !HOST_RE.test(o.host)) throw new ConfigError("host is missing or not a simple host name");
  let tokenFile = "~/.bridge-token";
  if (o.token_file !== undefined) {
    if (typeof o.token_file !== "string" || o.token_file === "") throw new ConfigError("token_file must be a non-empty string");
    tokenFile = o.token_file;
  }
  tokenFile = expandHome(tokenFile);
  if (!path.isAbsolute(tokenFile)) throw new ConfigError("token_file must be an absolute path or start with ~/");
  const allow: Allow = { transcripts: true, terminals: true, keys: true };
  if (o.allow !== undefined) {
    if (!o.allow || typeof o.allow !== "object" || Array.isArray(o.allow)) throw new ConfigError("allow must be an object");
    const a = o.allow as Record<string, unknown>;
    for (const k of Object.keys(a)) {
      // A typo here (e.g. "terminal": false) must not silently leave terminals on.
      if (!ALLOW_KEYS.has(k)) throw new ConfigError(`unknown allow key "${k}"`);
      if (typeof a[k] !== "boolean") throw new ConfigError(`allow.${k} must be true or false`);
      allow[k as keyof Allow] = a[k] as boolean;
    }
  }
  return { url, host: o.host, tokenFile, allow };
}

export function loadConfig(file: string): Config {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new ConfigError(`cannot read config ${file}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
  }
  return parseConfig(text);
}

/** Read at each connection attempt. The value is never logged. */
export function readToken(file: string): string {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new ConfigError(`cannot read token file ${file}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
  }
  const t = text.trim();
  if (t === "") throw new ConfigError(`token file ${file} is empty`);
  if (/[\s]/.test(t)) throw new ConfigError(`token file ${file} must hold one token on one line`);
  return t;
}

/** Mode bits beyond 0600 on the token file, or null if fine / unknown. Always null on Windows, where modes mean nothing. */
export function looseMode(file: string, platform: string = process.platform): string | null {
  if (platform === "win32") return null;
  try {
    const st = fs.statSync(file);
    if ((st.mode & 0o077) !== 0) return (st.mode & 0o777).toString(8);
  } catch {
    /* reported elsewhere */
  }
  return null;
}

/** `<url>/agent`, keeping any path prefix. */
export function agentEndpoint(url: string): string {
  const u = new URL(url);
  u.pathname = u.pathname.replace(/\/+$/, "") + "/agent";
  return u.toString();
}
