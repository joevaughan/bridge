import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Allow {
  transcripts: boolean;
  terminals: boolean;
  keys: boolean;
  /** 2.3: start sessions from the Bridge. Default false. */
  launch?: boolean;
  /** 2.3: prompt, interrupt, end, change mode. Default false. */
  steer?: boolean;
}

/** The modes the Bridge may ever start or set (section 13.1). */
export const STEERABLE_MODES = ["default", "acceptEdits", "plan", "auto"] as const;
export type SteerMode = (typeof STEERABLE_MODES)[number];

export interface LaunchConfig {
  /** Absolute, ~ expanded. A launch folder's real path must be one of these or inside one. */
  roots: string[];
  modes: SteerMode[];
  /** Sessions started by the Bridge and still alive. */
  max: number;
  /** The Claude Code binary: a name looked up on PATH, or an absolute path. */
  claude: string;
}

export interface SteerConfig {
  modes: SteerMode[];
}

export interface Config {
  url: string; // as written, validated
  host: string;
  tokenFile: string; // absolute, ~ expanded
  allow: Allow;
  /** Absent means the defaults (config objects built in code, e.g. by 1.x tests). */
  launch?: LaunchConfig;
  steer?: SteerConfig;
}

export function defaultLaunchConfig(): LaunchConfig {
  return { roots: ["/"], modes: [...STEERABLE_MODES], max: 8, claude: "claude" };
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

const TOP_KEYS = new Set(["url", "host", "token_file", "allow", "launch", "steer"]);
const ALLOW_KEYS = new Set(["transcripts", "terminals", "keys", "launch", "steer"]);
const LAUNCH_KEYS = new Set(["roots", "modes", "max", "claude"]);
const STEER_KEYS = new Set(["modes"]);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** `launch.modes` / `steer.modes`: a non-empty list of the four steerable modes. */
export function parseModes(v: unknown, where: string): SteerMode[] {
  if (!Array.isArray(v) || v.length === 0) throw new ConfigError(`${where} must be a non-empty list of modes`);
  const out: SteerMode[] = [];
  for (const m of v) {
    if (m === "bypassPermissions" || m === "dontAsk")
      throw new ConfigError(
        `${where}: "${m}" is never allowed from the Bridge: it lets Claude Code act without asking anyone, so it can only be chosen by hand at the terminal. Allowed: ${STEERABLE_MODES.join(", ")}`,
      );
    if (typeof m !== "string" || !(STEERABLE_MODES as readonly string[]).includes(m))
      throw new ConfigError(`${where}: ${JSON.stringify(m)} is not a mode the Bridge can use (allowed: ${STEERABLE_MODES.join(", ")})`);
    if (!out.includes(m as SteerMode)) out.push(m as SteerMode);
  }
  return out;
}

/**
 * One `launch.roots` entry, by the rules of `platform` (a pure function of
 * its arguments; tests pass every platform). Windows: a drive path (`E:\src`,
 * `c:/work`, `~\x`); UNC and device paths refused. Elsewhere: absolute
 * (`/srv`, `~/x`). Returns the resolved path; throws ConfigError.
 */
export function checkRoot(r: unknown, i: number, platform: string): string {
  if (typeof r !== "string" || r === "" || r.includes("\0")) throw new ConfigError(`launch.roots[${i}] must be a folder path`);
  const p = expandHome(r, platform);
  if (platform === "win32") {
    // Drive paths only: UNC (\\server\share) and device paths (\\?\C:\) are refused (section 21.6).
    if (!/^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}/.test(p)) throw new ConfigError(`launch.roots[${i}] (${JSON.stringify(r)}) must be a drive path such as E:\\src (UNC paths are not allowed)`);
    return path.win32.resolve(p);
  }
  if (!path.posix.isAbsolute(p)) throw new ConfigError(`launch.roots[${i}] (${JSON.stringify(r)}) is not absolute; write it starting with / (or ~/)`);
  return path.posix.resolve(p);
}

/** `launch.claude` by the rules of `platform`: a name on PATH, or an absolute (Windows: drive) path. Throws ConfigError. */
export function checkClaude(b: unknown, platform: string): string {
  if (typeof b !== "string" || b === "" || /[\x00-\x1f;]/.test(b)) throw new ConfigError("launch.claude must be a command name or an absolute path (no control characters or ;)");
  if (platform === "win32") {
    const p = /[\\/]/.test(b) ? expandHome(b, platform) : b;
    if (/[\\/]/.test(p) && !/^[A-Za-z]:[\\/]/.test(p)) throw new ConfigError("launch.claude must be a name looked up on PATH or a drive path (e.g. C:\\Users\\me\\.local\\bin\\claude.exe)");
    return p;
  }
  const p = b.includes("/") ? expandHome(b, platform) : b;
  if (p.includes("/") && !path.posix.isAbsolute(p)) throw new ConfigError("launch.claude must be a name looked up on PATH or an absolute path");
  return p;
}

function parseLaunch(v: unknown, platform: string = process.platform): LaunchConfig {
  const c = defaultLaunchConfig();
  if (v === undefined) return c;
  if (!isObj(v)) throw new ConfigError("launch must be an object");
  for (const k of Object.keys(v)) if (!LAUNCH_KEYS.has(k)) throw new ConfigError(`unknown launch key "${k}"`);
  if (v.roots !== undefined) {
    if (!Array.isArray(v.roots) || v.roots.length === 0) throw new ConfigError("launch.roots must be a non-empty list of absolute folders");
    c.roots = v.roots.map((r, i) => checkRoot(r, i, platform));
  }
  if (v.modes !== undefined) c.modes = parseModes(v.modes, "launch.modes");
  if (v.max !== undefined) {
    if (typeof v.max !== "number" || !Number.isInteger(v.max) || v.max < 1 || v.max > 64) throw new ConfigError("launch.max must be a whole number from 1 to 64");
    c.max = v.max;
  }
  if (v.claude !== undefined) {
    c.claude = checkClaude(v.claude, platform);
  }
  return c;
}

function parseSteer(v: unknown): SteerConfig {
  const c: SteerConfig = { modes: [...STEERABLE_MODES] };
  if (v === undefined) return c;
  if (!isObj(v)) throw new ConfigError("steer must be an object");
  for (const k of Object.keys(v)) if (!STEER_KEYS.has(k)) throw new ConfigError(`unknown steer key "${k}"`);
  if (v.modes !== undefined) c.modes = parseModes(v.modes, "steer.modes");
  return c;
}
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

/**
 * The `launch` and `steer` objects of config.json, validated by the same
 * rules, for an embedder that keeps its own configuration (agent-shell).
 * Throws ConfigError. `platform` decides the path rules (default: this one).
 */
export function parseSessionSettings(launch: unknown, steer: unknown, platform: string = process.platform): { launch: LaunchConfig; steer: SteerConfig } {
  return { launch: parseLaunch(launch, platform), steer: parseSteer(steer) };
}

export function parseConfig(text: string, platform: string = process.platform): Config {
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
  // launch and steer appear only when written; absent means false wherever they are used.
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
  const launch = parseLaunch(o.launch, platform);
  const steer = parseSteer(o.steer);
  return { url, host: o.host, tokenFile, allow, launch, steer };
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
