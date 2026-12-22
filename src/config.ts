import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type Fields = Record<string, unknown>;
export type Kind = "auth" | "protocol" | "quota" | "process_exit" | "timeout" | "cancelled" | "configuration";

export class Failure extends Error {
  constructor(readonly kind: Kind, message: string) {
    super(`${kind}: ${message}`);
    this.name = "AgyFailure";
  }
}

export function object(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

const authMethods = ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"] as const;
export const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface TargetConfig { id: string; name?: string; aliases?: string[]; efforts?: string[]; defaultEffort?: string }
export const targetId = /^[\w.-]+(?:\/[\w.-]+)*$/;
const aliasId = /^[a-zA-Z0-9][\w.-]*$/;
const mentionEfforts: Record<string, true> = { minimal: true, low: true, medium: true, high: true, xhigh: true, max: true, persistent: true };

/** Expose only ACP values that the host can represent as canonical effort modifiers. */
export function isMentionEffort(value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(mentionEfforts, value);
}

function validateTargets(targets: TargetConfig[]): void {
  const invalid = () => new Failure("configuration", "invalid delegationTargets: use unique IDs and aliases, canonical efforts and a matching defaultEffort");
  if (!Array.isArray(targets)) throw invalid();
  const keys = new Set<string>();
  for (const target of targets) {
    if (!target || typeof target.id !== "string" || !targetId.test(target.id) ||
      Object.keys(target).some(key => !["id", "name", "aliases", "efforts", "defaultEffort"].includes(key)) ||
      (target.name !== undefined && !text(target.name)?.trim()) ||
      (target.aliases !== undefined && (!Array.isArray(target.aliases) || !target.aliases.every((v: unknown) => typeof v === "string" && aliasId.test(v)))) ||
      (target.efforts !== undefined && (!Array.isArray(target.efforts) || !target.efforts.every(isMentionEffort) || new Set(target.efforts).size !== target.efforts.length)) ||
      (target.defaultEffort !== undefined && (!isMentionEffort(target.defaultEffort) || (target.efforts && !target.efforts.includes(target.defaultEffort))))) throw invalid();
    for (const key of [target.id, ...target.aliases ?? []]) {
      if (keys.has(key)) throw invalid();
      keys.add(key);
    }
  }
}

export interface Config {
  executable: string;
  appDataDir: string;
  stateDir: string;
  authMethod?: (typeof authMethods)[number];
  taskModel?: string;
  taskEffort?: string;
  delegationTargets: TargetConfig[];
  idleMs: number;
  rpcTimeoutMs: number;
  turnTimeoutMs: number;
  cancelMs: number;
  permissionMs: number;
  permissionMode: "inherit" | "ask" | "policy";
  headlessAllow: { kind: string; input: Fields }[];
  ircPort: number;
}

/** Read only supplied settings. Missing keys take documented schema defaults; malformed values fail. */
export function configuration(env: NodeJS.ProcessEnv): Config {
  let input: Fields = {};
  if (env.OMP_AGY_CONFIG !== undefined) {
    let decoded: unknown;
    try { decoded = JSON.parse(env.OMP_AGY_CONFIG); }
    catch { throw new Failure("configuration", "OMP_AGY_CONFIG must contain a JSON object"); }
    if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) throw new Failure("configuration", "OMP_AGY_CONFIG must contain a JSON object");
    input = object(decoded);
  }
  const defaults: Config = {
    executable: Bun.which("agy.real") ?? "agy", stateDir: join(homedir(), ".omp", "omp-agy-acp"), idleMs: 0,
    appDataDir: "antigravity-omp-subagent",
    rpcTimeoutMs: 0, turnTimeoutMs: 0, cancelMs: 1_500, permissionMs: 0,
    permissionMode: "inherit", headlessAllow: [], ircPort: 0,
    authMethod: undefined,
    taskModel: undefined, taskEffort: undefined,
    delegationTargets: [],
  };
  for (const key of Object.keys(input)) if (!Object.hasOwn(defaults, key)) throw new Failure("configuration", `unknown option ${key}`);
  const config = { ...defaults, ...input } as Config;
  validateTargets(config.delegationTargets);
  for (const key of ["executable", "stateDir"] as const) {
    if (!text(config[key])) throw new Failure("configuration", `${key} must be a non-empty string`);
  }
  if (typeof config.appDataDir !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(config.appDataDir) ||
      /^antigravity-(cli|acp)$/i.test(config.appDataDir)) {
    throw new Failure("configuration", "appDataDir must be a dedicated directory name starting with a letter or digit and containing only ASCII letters, digits, _ or -; antigravity-cli and antigravity-acp are reserved");
  }
  if (!isAbsolute(config.stateDir)) throw new Failure("configuration", "stateDir must be absolute");
  if (config.authMethod !== undefined && !authMethods.includes(config.authMethod)) {
    throw new Failure("configuration", `authMethod must be one of ${authMethods.join(", ")}`);
  }
  if ((config.taskModel !== undefined && (typeof config.taskModel !== "string" || !targetId.test(config.taskModel))) ||
    (config.taskEffort !== undefined && !text(config.taskEffort)?.trim())) {
    throw new Failure("configuration", "taskModel and taskEffort must specify an agy model and effort");
  }
  for (const key of ["idleMs", "rpcTimeoutMs", "turnTimeoutMs", "cancelMs", "permissionMs", "ircPort"] as const) {
    const zeroAllowed = key !== "cancelMs";
    if (!Number.isSafeInteger(config[key]) || config[key] < (zeroAllowed ? 0 : 1) || config[key] > (key === "ircPort" ? 65535 : 2147483647)) {
      throw new Failure("configuration", `${key} is outside its permitted integer range`);
    }
  }
  if (!["ask", "policy", "inherit"].includes(config.permissionMode)) throw new Failure("configuration", "permissionMode must be inherit, ask or policy");
  if (!Array.isArray(config.headlessAllow) || config.headlessAllow.some(rule =>
    !text(object(rule).kind) || !object(rule).input || typeof object(rule).input !== "object" || Array.isArray(object(rule).input))) {
    throw new Failure("configuration", "headlessAllow must contain exact {kind,input} rules");
  }
  return config;
}

/** Convert provider errors to short public messages without provider-supplied payloads or credentials. */
export function providerFailure(value: unknown): Failure {
  const data = object(value);
  const message = String(data.message ?? "");
  if (data.code === -32002) return new Failure("protocol", "agy session not found (code -32002); no new session was opened");
  if (data.code === -32000 && /auth/i.test(message) || /authentication required|not signed in|unauthenticated/i.test(message)) {
    return new Failure("auth", "agy requires credentials available in its own runtime");
  }
  if (/quota|rate.limit|resource.exhausted/i.test(message) || data.code === 429) return new Failure("quota", "agy reported a quota or rate limit");
  return new Failure("protocol", `agy rejected the request${typeof data.code === "number" ? ` (code ${data.code})` : ""}`);
}
