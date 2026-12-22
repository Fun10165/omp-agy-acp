import type { HostApi } from "./host.ts";
import { buildTaskTool, type Dispatch } from "./dispatch.ts";
import { captureSpawnPolicy } from "./omp-settings.ts";

const AGY_DESCRIPTION_MARKER = "# Antigravity (agy)";
const AGY_AGENT_DESCRIPTION = 'Use "agy" or an explicitly user-tagged Antigravity m<N> for an external session. Other names use native OMP agents.';
const AGY_MODEL_DESCRIPTION = 'For agy, use an advertised base model ID such as "gemini-4-neon". A suffix of -low, -medium, -high, or -xhigh sets effort as well. Example: "gemini-4-neon-high".';
const AGY_EFFORT_DESCRIPTION = 'For agy, use an effort advertised for its model (e.g. low, medium, high, xhigh or max). With a combined model ID, omit effort or match the suffix. Native OMP accepts only lo, med or hi when enabled.';

type SchemaObject = Record<string, unknown>;

function isSchemaObject(value: unknown): value is SchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function agySection(batch: boolean): string {
  const locative = batch ? "inside a `tasks[]` item" : "at the top level";
  return `\n\n${AGY_DESCRIPTION_MARKER}\nSet \`agent: "agy"\` ${locative} outside plan mode to delegate to Antigravity. Use the same assignment fields with an Antigravity m<N>, omitting model and effort. Supply task or steps, never both. Use non-empty shared context in a batch. Nonempty tools, speed and grouped wake: "all" across agents cannot be implemented for agy.
OMP task.perCallModel and task.enableEffort apply. ${AGY_MODEL_DESCRIPTION} ${AGY_EFFORT_DESCRIPTION}`;
}

/** Modify only a private copy of the host's cached wire schema. Reject unfamiliar layouts. */
function mergeNativeSchema(wire: SchemaObject): { schema: SchemaObject; batch: boolean } {
  const schema = structuredClone(wire);
  const root = schema.properties;
  if (!isSchemaObject(root)) throw new Error("native task has no object properties");
  const batch = "tasks" in root;
  const target = isSchemaObject(root.tasks) ? root.tasks.items : batch ? undefined : schema;
  if (!isSchemaObject(target) || !isSchemaObject(target.properties)) {
    throw new Error("unsupported native tasks[] item schema");
  }
  const fields = target.properties;
  if (!isSchemaObject(fields.task) && !isSchemaObject(fields.steps)) {
    throw new Error("native task declares neither task nor steps");
  }
  // OMP checks work and effort in planSpawns; assignment() checks the agy branch.
  if (Array.isArray(target.required) && target.required.includes("steps")) {
    target.required = target.required.filter(key => key !== "steps");
  }
  fields.task ??= { type: "string", description: "Complete instructions; use task or steps, not both." };
  for (const [key, description] of [["agent", AGY_AGENT_DESCRIPTION], ["model", AGY_MODEL_DESCRIPTION]] as const) {
    const field = fields[key] ??= { type: "string" };
    if (!isSchemaObject(field)) throw new Error(`unsupported native ${key} schema`);
    field.description = field.description ? `${field.description} ${description}` : description;
  }
  // OMP's lo|med|hi enum cannot express model-specific Antigravity effort names.
  fields.effort = { type: "string", description: AGY_EFFORT_DESCRIPTION };
  return { schema, batch };
}

interface TaskDefinition { readonly description: string; parameters: unknown }

/** Keep the builtin ToolInfo, whose description is live. Its parameters are a startup
 * snapshot: session_switch (including /resume) exposes only our replacement via getAllTools. */
async function nativeTask(host: HostApi): Promise<TaskDefinition> {
  const task = host.getAllTools?.().find(tool => tool.name === "task");
  if (!task) throw new Error("no task tool is registered");
  if (task.sourceInfo?.source !== "builtin") throw new Error("registered task is not a verified builtin");
  const description = task.description;
  if (typeof description !== "string") throw new Error("native task has no description");
  // Only OMP resolves this virtual module. A static import would break legacy hosts and the standalone harness.
  const { toolWireSchema } = await import("@oh-my-pi/pi-ai");
  const wire = toolWireSchema({ name: task.name, description, parameters: task.parameters });
  const { schema, batch } = mergeNativeSchema(wire);
  const section = agySection(batch);
  return { get description() { return task.description + section; }, parameters: schema };
}

/** Replace a verified builtin once. Legacy hosts without a registry use the static tool. */
export function registerTask(host: HostApi, dispatch: Dispatch, onReady: () => void): void {
  if (!host.getAllTools) {
    host.on("session_start", (_event, ctx) => { if (ctx) dispatch.spawns = captureSpawnPolicy(host, ctx); });
    host.registerTool(buildTaskTool(host, dispatch, legacyTask(host.zod)));
    onReady();
    return;
  }
  let registered = false;
  host.on("session_start", async (_event, ctx) => {
    if (ctx) dispatch.spawns = captureSpawnPolicy(host, ctx);
    if (registered) return;
    let native: TaskDefinition;
    try {
      native = await nativeTask(host);
    } catch (error) {
      console.warn("[omp-agy-acp] Leaving task unchanged:", error instanceof Error ? error.message : String(error));
      return;
    }
    if (registered) return;
    host.registerTool(buildTaskTool(host, dispatch, native));
    registered = true;
    onReady();
  });
}

function legacyTask(z: HostApi["zod"]): TaskDefinition {
  const item = {
    agent: z.string().describe('Select "agy" for Antigravity. Other agents use native omp task.').optional(),
    name: z.string().describe("Optional name for the agy or native agent.").optional(),
    task: z.string().describe("Assignment text, or supply steps.").optional(),
    wake: z.enum(["each", "all"]).optional(),
    solutionSpace: z.string().describe("Optional constraints or latitude for the agy or native assignment.").optional(),
    model: z.string().describe(AGY_MODEL_DESCRIPTION).optional(),
    effort: z.string().describe(AGY_EFFORT_DESCRIPTION).optional(),
    steps: z.array(z.string()).describe("Ordered stages, instead of task.").optional(),
    outputSchema: z.union([z.record(z.string(), z.unknown()), z.boolean(), z.string(), z.null()])
      .describe("JSON Schema for the final result.").optional(),
    schemaMode: z.string().describe("strict or permissive.").optional(),
    tools: z.array(z.string()).describe("Native OMP tasks only. Omit for agy, which uses the tools available in its own session.").optional(),
    isolated: z.boolean().describe("Use an isolated checkout.").optional(),
  };
  const fallbackDescription = "Delegate a task." + agySection(false);
  return {
    description: fallbackDescription,
    parameters: z.object({
      ...item,
      context: z.string().describe("Optional context for agy or native tasks. In a batch, set it once at the top level for all items.").optional(),
      tasks: z.array(z.object(item).passthrough()).describe("Batch of agy or native assignments. Each agy item can choose its own model and effort.").optional(),
    }).passthrough(),
  };
}
