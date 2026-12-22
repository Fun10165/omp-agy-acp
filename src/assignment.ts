import { Validator, type Schema } from "@cfworker/json-schema";
import { Failure, object, targetId, text, type Config, type Fields } from "./config.ts";
import { isolationBackend } from "./execution.ts";
import type { Context, DelegationBinding, HostApi } from "./host.ts";
import { checkModel, owner, type IrcSettings } from "./omp-settings.ts";
import type { RecordState } from "./store.ts";

export interface Assignment {
  index: number;
  state: RecordState;
  isolated: boolean;
  pinned?: DelegationBinding;
  route?: string;
}

const invalid = (message: string): never => { throw new Failure("configuration", message); };
/** Decode one extra layer only for uniformly escaped JSON; preserve prose containing a single literal escape. */
function normalized(value: string): string {
  if (/\\(?:["\\/]|u[\da-fA-F]{4})|\\.[^\\]*\\./.test(value)) {
    try { value = JSON.parse(`"${value}"`); } catch { /* Already decoded text, e.g. a Windows path. */ }
  }
  return value.trim().replace(/\r\n?/g, "\n");
}

/** Group as native task does: at most four prompts, extra steps in the earliest groups. */
function stages(item: Fields): string[] {
  if (item.task !== undefined && item.steps !== undefined) invalid("Provide `task` or `steps`, not both.");
  if (item.steps === undefined) {
    if (!text(item.task)?.trim()) invalid("Missing `task`. Provide complete, self-contained instructions for the agent.");
    return [normalized(item.task as string)];
  }
  if (!Array.isArray(item.steps) || !item.steps.length || item.steps.some(s => !text(s)?.trim())) {
    return invalid("Invalid `steps`: provide a non-empty list of non-empty instructions.");
  }
  const steps = item.steps.map(normalized);
  if (steps.length === 1) return steps;
  const groups = Math.min(steps.length, 4);
  let first = 0;
  return Array.from({ length: groups }, (_, index) => {
    const size = Math.floor(steps.length / groups) + Number(index < steps.length % groups);
    const parts = steps.slice(first, first + size).map((s, i) => `# Step ${first + i + 1} of ${steps.length}\n${s}`);
    first += size;
    parts.push(first === steps.length
      ? `Last ${size > 1 ? "steps" : "step"}: your final message is the result of the whole assignment and MUST cover every step.`
      : `Do ONLY ${size > 1 ? "these steps" : "this step"}, then report as your final message. Step ${first + 1} arrives after; NEVER start it early.`);
    return parts.join("\n\n");
  });
}

/** Selectors use exact ACP IDs; never translate another provider's credentials or try an unrequested fallback. */
function selector(raw: unknown, pinned?: string) {
  if (Array.isArray(raw)) {
    if (raw.length !== 1) return invalid("agy requires a single exact model; native role/fallback chains cannot be resolved by ACP");
    raw = raw[0];
  }
  if (raw === undefined || raw === null || typeof raw === "string" && !raw.trim()) return {};
  if (typeof raw !== "string") return invalid("agy model must be a string");
  const value = raw.trim().replace(/^(?:agy|antigravity)\//, "");
  if (pinned === value) return { model: pinned };
  const match = /^(.+?)(?:-(low|medium|high|xhigh)|:([\w-]+))?$/.exec(value);
  if (!match || !targetId.test(match[1])) return invalid("Expected one exact Antigravity model ID");
  return { model: match[1], effort: match[2] ?? match[3] };
}

/** Build a local validator with no remote schema fetching or generated executable code. */
export function validator(schema: object | boolean): Validator {
  const draft = object(schema).$schema;
  const version = draft === undefined || /draft-07/.test(String(draft)) ? "7"
    : /2020-12/.test(String(draft)) ? "2020-12" : /2019-09/.test(String(draft)) ? "2019-09" : invalid("Unsupported outputSchema dialect");
  try { return new Validator(schema as Schema | boolean, version); }
  catch { return invalid("Invalid outputSchema"); }
}

function outputContract(item: Fields, settings: IrcSettings): Pick<RecordState, "outputSchema" | "schemaMode"> {
  if (item.schemaMode !== undefined && item.schemaMode !== "strict" && item.schemaMode !== "permissive") return invalid("schemaMode must be strict or permissive");
  let schema = item.outputSchema;
  if (schema === undefined || schema === null || settings.get?.("task.structured") === false) return {};
  if (typeof schema === "string") {
    try { schema = JSON.parse(schema); } catch { return invalid("agy requires a JSON Schema object or boolean, not a native schema expression"); }
  }
  if (typeof schema !== "boolean" && (!schema || typeof schema !== "object" || Array.isArray(schema))) return invalid("Invalid outputSchema");
  validator(schema);
  return { outputSchema: schema, schemaMode: item.schemaMode ?? "permissive" };
}

/** Validate every external item before a registration, native dispatch or ACP process exists. */
export function assignment(item: Fields, index: number, shared: string | undefined, binding: DelegationBinding | undefined,
  config: Config, settings: IrcSettings, ctx: Context): Assignment {
  if (binding?.speed !== undefined || item.speed !== undefined) invalid("agy does not support speed");
  if (item.tools !== undefined && (!Array.isArray(item.tools) || item.tools.length)) invalid("agy cannot execute OMP eval-defined tools");
  if (item.schema !== undefined) invalid("Use outputSchema instead of schema");
  if (item.isolated !== undefined && typeof item.isolated !== "boolean") invalid("isolated must be boolean");
  if (item.isolated) isolationBackend(settings);
  for (const key of ["name", "solutionSpace", "effort"]) {
    if (item[key] !== undefined && typeof item[key] !== "string") invalid(`${key} must be a string`);
  }
  const prompts = stages(item);
  prompts[0] = [shared && `⁂ Context\n${normalized(shared)}`, "⁂ Coop\nYou are operating on a piece of work assigned to you by the main agent.",
    `Complete assignment thoroughly:\n\n${prompts[0]}`].filter(Boolean).join("\n\n");
  const request = selector(item.model, binding?.model);
  const explicit = text(item.effort)?.trim();
  if (item.effort !== undefined && !explicit) invalid("agy effort cannot be blank");
  if (request.effort && explicit && request.effort !== explicit) {
    invalid(`agy effort ${JSON.stringify(explicit)} conflicts with the ${JSON.stringify(request.effort)} suffix in model ${JSON.stringify(item.model)}`);
  }
  if (binding) {
    if (!targetId.test(binding.model) || binding.effort !== undefined && !binding.effort.trim()) invalid("invalid agy mention binding");
    if (request.model && request.model !== binding.model || binding.effort && (request.effort ?? explicit) && binding.effort !== (request.effort ?? explicit)) {
      invalid(`explicit model or effort conflicts with the user-tagged agy assignment ${item.agent}`);
    }
  } else if (request.model) checkModel(request.model, config, settings, ctx);
  const configured = object(settings.get?.("task.agentModelOverrides")).agy;
  const override = binding || request.model ? {} : selector(configured ?? config.taskModel ?? settings.taskRole);
  const model = binding?.model ?? request.model ?? override.model ?? (ctx.model?.provider === "antigravity" ? ctx.model.id : undefined);
  const hint = settings.get?.("task.enableEffort") === false ? undefined : explicit;
  const target = config.delegationTargets.find(t => t.id === model);
  const effort = binding?.effort ?? request.effort ?? hint ?? override.effort ?? target?.defaultEffort ?? config.taskEffort;
  const task = prompts.join("\n\n");
  return { index, isolated: item.isolated === true, pinned: binding, state: {
    key: crypto.randomUUID(), cwd: ctx.cwd, name: text(item.name)?.trim() ?? "", model, effort, task,
    origin: "task", configured: false, prompts, completed: 0, ...outputContract(item, settings),
  } };
}

/** Invoke the actual owning extension runner once. A blocked or conflicting route prevents the entire batch. */
export async function route(job: Assignment, host: HostApi, ctx: Context, callId: string, signal?: AbortSignal): Promise<void> {
  const { state, index } = job;
  const result = await owner(host, ctx)?.extensionRunner?.emitBeforeSubagentSpawn?.({
    type: "before_subagent_spawn", agent: "agy", invocationKind: "task", patterns: state.model ? [`antigravity/${state.model}`] : [],
    spawnKey: `${callId}:${index}`, parentToolCallId: callId, itemIndex: index,
  }, signal);
  if (result?.block) invalid(result.reason ?? "Subagent spawn blocked by extension.");
  if (result?.model === undefined) return;
  const selection = selector(result.model);
  if (!selection.model) return;
  if (job.pinned && (selection.model !== job.pinned.model || selection.effort && job.pinned.effort && selection.effort !== job.pinned.effort)) {
    invalid("Spawn hook conflicts with the user's agy mention");
  }
  state.model = selection.model;
  state.effort = selection.effort ?? state.effort;
  job.route = result.note;
}
