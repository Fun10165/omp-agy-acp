import { efforts, Failure, object, text, type Config } from "./config.ts";
import type { Context, HostApi } from "./host.ts";

export interface IrcSettings {
  readonly scope: object;
  peerMessaging(): boolean;
  get?(key: string, operator?: boolean): unknown;
  modelGrants?: string[];
  taskRole?: string;
}

/** Resolve settings once per dispatch. Only the operator's layers can grant a model. */
export async function resolveIrcSettings(context: Context): Promise<IrcSettings> {
  const [{ lookup }, { findScopedSettings }] = await Promise.all([
    import("@oh-my-pi/pi-coding-agent/config/registry"),
    import("@oh-my-pi/pi-coding-agent/config/settings"),
  ]).catch(() => { throw new Failure("configuration", "cannot load the OMP task policy"); });
  const scope = findScopedSettings(context.cwd);
  if (!scope || !lookup("task.peerMessaging")) throw new Failure("configuration", "cannot read the OMP task policy");
  const authority = scope.grantAuthority?.();
  const get = (key: string, operator = false) => {
    const source = operator ? authority : scope;
    return source && lookup(key)?.get(source);
  };
  const roles = authority?.getModelRoles?.();
  const role = scope.getModelRoles?.().task;
  return { scope, get, peerMessaging: () => get("task.peerMessaging") === true,
    taskRole: typeof role === "string" && /^(?:antigravity|agy)\//.test(role) ? role : undefined,
    modelGrants: Object.values(roles ?? {}).flat().filter((s): s is string => typeof s === "string") };
}

/** Never dispatch hooks through an unrelated agent (including an advisor sharing a runner). */
export function owner(host: HostApi, ctx: Context) {
  const session = host.pi.AgentRegistry.global().get(ctx.agent.id)?.session;
  return session?.sessionManager === ctx.sessionManager ? session : undefined;
}

/** The live builtin's ToolSession may be available only before registerTool shadows it. */
export function captureSpawnPolicy(host: HostApi, ctx: Context) {
  const task = object(owner(host, ctx)?.getToolByName?.("task"));
  const session = object(task.session);
  if (typeof session.getSessionSpawns !== "function" || session.sessionManager !== ctx.sessionManager) return;
  const read = session.getSessionSpawns as () => unknown;
  return () => read.call(session);
}

/** Unknown subagent capabilities fail closed. Plan mode cannot constrain Antigravity's native tools. */
export function checkSpawn(ctx: Context, settings: IrcSettings, spawns: unknown): void {
  const depth = ctx.agent.depth ?? (ctx.agent.kind === "sub" ? 1 : 0);
  const limit = settings.get?.("task.maxRecursionDepth");
  if (ctx.sessionModes?.getState().plan.status === "active") throw new Failure("configuration", "agy cannot enforce OMP's read-only plan mode");
  if (typeof limit === "number" && limit >= 0 && depth >= limit) {
    throw new Failure("configuration", `Cannot spawn another agent at task depth ${depth}; maximum depth is ${limit}.`);
  }
  const disabled = settings.get?.("task.disabledAgents");
  const mcp = object(settings.get?.("task.agentMcp")).agy;
  if (mcp === true || mcp === "*" || Array.isArray(mcp) && mcp.length > 0) {
    throw new Failure("configuration", "task.agentMcp.agy requires OMP MCP servers; ACP cannot inherit their authorization");
  }
  if (Array.isArray(disabled) && disabled.includes("agy") || process.env.PI_BLOCKED_AGENT === "agy" || ctx.agent.name === "agy") {
    throw new Failure("configuration", "Cannot spawn 'agy': disabled or recursive agent");
  }
  if (spawns === undefined && ctx.agent.kind === "sub") throw new Failure("configuration", "Cannot verify this subagent's spawns policy");
  if (spawns === false || typeof spawns === "string" && spawns.trim() !== "*" && !spawns.split(",").some(name => name.trim() === "agy")) {
    throw new Failure("configuration", "This session's spawns policy does not allow agy");
  }
}

/** Only exact provider identities configured by the operator grant a per-call model. */
export function checkModel(model: string, config: Config, settings: IrcSettings, ctx: Context): void {
  if (!settings.get) return; // Legacy injected adapters have no settings registry.
  const identity = `antigravity/${model}`;
  for (const operator of [true, false]) {
    if (settings.get("task.perCallModel", operator) !== "on") throw new Failure("configuration", "Per-call model is disabled for task calls (task.perCallModel)");
    const allow = settings.get("task.perCallModelAllow", operator);
    if (Array.isArray(allow) && allow.length && !allow.includes(identity)) throw new Failure("configuration", `${identity} is outside task.perCallModelAllow`);
  }
  const override = object(settings.get("task.agentModelOverrides", true)).agy;
  const grants = [config.taskModel, ...config.delegationTargets.map(t => t.id), ...settings.modelGrants ?? [],
    ...(Array.isArray(override) ? override : [override]), ctx.model?.provider === "antigravity" ? ctx.model.id : undefined];
  if (!grants.some(value => typeof value === "string" && [identity, model].includes(value.split(":")[0].trim()))) {
    throw new Failure("configuration", `No operator configuration grants ${identity}; configure a delegationTarget or use a user-tagged mention`);
  }
}

/** Select the strictest applicable effort cap, using the longest case-insensitive model substring. */
export function ceiling(settings: IrcSettings, model: string): string | undefined {
  const global = text(settings.get?.("task.maxEffort"));
  const local = Object.entries(object(settings.get?.("task.maxEffortByModel")))
    .filter(([s]) => `antigravity/${model}`.toLowerCase().includes(s.toLowerCase()))
    .sort(([a], [b]) => b.length - a.length)[0]?.[1];
  const levels: readonly string[] = efforts;
  if (typeof local === "string" && levels.includes(local) && (!global || levels.indexOf(local) < levels.indexOf(global))) return local;
  return global;
}
