import { assignment, route, type Assignment } from "./assignment.ts";
import { Failure, object, text, type Config, type Fields } from "./config.ts";
import type { Context, DelegationBinding, HostApi, RunTurn, ToolResult, ToolUpdate } from "./host.ts";
import { checkSpawn, type IrcSettings } from "./omp-settings.ts";

export interface Reservation {
  id: string;
  jobId: string;
  recoveryKey: string;
  previousId?: string;
  commit(report?: (id: string, delta: Fields) => void): void;
  rollback(): Promise<void>;
}
export interface Dispatch {
  config: Config;
  settings(ctx: Context): Promise<IrcSettings>;
  spawns?: () => unknown;
  reserve(job: Assignment, ctx: Context, settings: IrcSettings, signal?: AbortSignal): Promise<Reservation>;
}
/** Mirror the same measured transcript events passed to startAgent. No guessed token counts or retry states. */
export function observeTurn(turn: RunTurn, report: (delta: Fields) => void): RunTurn {
  let toolCount = 0, requests = 0, tokens = 0;
  let recentTools: Fields[] = [];
  let recentOutput: string[] = [];
  return {
    ...turn,
    append(messages) {
      turn.append(messages);
      for (const message of Array.isArray(messages) ? messages : [messages]) {
        if (message.role === "assistant") {
          requests++;
          const total = object(message.usage).totalTokens;
          if (typeof total === "number") tokens += total;
          const content = Array.isArray(message.content) ? message.content.map(object) : [];
          toolCount += content.filter(block => block.type === "toolCall").length;
          const lines = content.flatMap(block => block.type === "text" && typeof block.text === "string" ? block.text.split("\n") : []);
          if (lines.length) recentOutput = lines.filter(Boolean).slice(-5).reverse();
          report({ toolCount, requests, tokens, recentOutput, resolvedModel: `antigravity/${message.model}` });
        } else if (message.role === "toolResult") {
          recentTools = [{ tool: message.toolName, args: "", isError: message.isError, endMs: Date.now() }, ...recentTools].slice(0, 5);
          report({ recentTools });
        }
      }
    },
    setActivity(description) { turn.setActivity(description); report({ lastIntent: description }); },
    setContextUsage(usage) { turn.setContextUsage?.(usage); report({ contextTokens: usage.used, contextWindow: usage.size }); },
  };
}

/** Each update is immutable: neither a returned registration nor a previously emitted row can change later. */
function progressReporter(result: ToolResult, started: number, update: ToolUpdate) {
  const details = result.details!;
  let rows = details.progress as Fields[];
  const initial = details.results as Fields[];
  return (id: string, delta: Fields) => {
    const durationMs = Date.now() - started;
    rows = rows.map(row => row.id === id ? { ...row, ...delta, durationMs } : row);
    const row = rows.find(row => row.id === id)!;
    const results = initial.map(item => {
      const progress = rows.find(r => r.id === item.id);
      return progress ? { ...item, status: progress.status } : item;
    });
    const settled = rows.every(r => ["completed", "failed", "aborted"].includes(String(r.status)));
    const state = settled ? rows.some(r => r.status !== "completed") ? "failed" : "completed" : "running";
    update({ content: [{ type: "text", text: `${id}: ${delta.error ?? delta.lastIntent ?? row.status}` }],
      details: { ...details, totalDurationMs: durationMs, progress: rows, results, async: { ...object(details.async), state } } });
  };
}


function checkBatch(params: Fields, items: Fields[] | undefined, settings: IrcSettings): void {
  if (params.schema !== undefined) throw new Failure("configuration", "The task tool uses `outputSchema`; rename the stale `schema` field.");
  if (settings.get?.("task.batch") === false && (params.tasks !== undefined || params.context !== undefined)) {
    throw new Failure("configuration", "task.batch is disabled; omit tasks and context");
  }
  if (params.tasks !== undefined && !items?.length) throw new Failure("configuration", "Provide a non-empty tasks array");
  if (items) {
    for (const key of ["agent", "model", "steps", "task", "effort", "outputSchema", "schemaMode", "tools", "speed"]) {
      if (params[key] !== undefined && !(key === "model" && typeof params.model === "string" && !params.model.trim())) {
        throw new Failure("configuration", `Top-level \`${key}\` is not part of the batch shape. Put it in tasks[] items.`);
      }
    }
    if (!text(params.context)?.trim()) throw new Failure("configuration", "Missing `context`. Provide the shared background for this batch.");
    const names = new Set<string>();
    for (const item of items) {
      const name = text(item.name)?.trim().toLowerCase();
      if (!name) continue;
      if (names.has(name)) throw new Failure("configuration", `Duplicate task name '${name}'. Provided names must be unique within a call (case-insensitive).`);
      names.add(name);
    }
  }
  for (const { wake } of [params, ...items ?? []]) {
    if (wake !== undefined && wake !== "each" && wake !== "all") throw new Failure("configuration", 'Invalid `wake`. Use "each" or "all".');
  }
}

/** Preserve native details and retarget indices from the forwarded subset to the original batch. */
function merge(native: ToolResult | undefined, indices: number[], jobs: Assignment[], handles: Reservation[], started: number, lifecycle: boolean, irc: boolean): ToolResult {
  const details = native?.details;
  const background = object(details?.async);
  const nativeJobs = Array.isArray(background.jobIds) ? background.jobIds : background.jobId ? [background.jobId] : [];
  const mapped = (rows: unknown) => Array.isArray(rows) ? rows.map((row, i) => ({ ...row, index: indices[row.index ?? i] })) : [];
  const ordered = (a: Fields, b: Fields) => Number(a.index) - Number(b.index);
  const ids = [...nativeJobs.map((id, i) => ({ index: indices[i], id })), ...handles.map((h, i) => ({ index: jobs[i].index, id: h.jobId }))].sort(ordered).map(x => x.id);
  const elapsed = Date.now() - started;
  const external = jobs.map(({ index, state, route }, i) => {
    const { id, jobId, recoveryKey } = handles[i];
    return { index, id, jobId, recoveryKey, agent: "agy", agentSource: "user", task: state.task, assignment: state.task,
      status: "pending", ...(route && { resolvedModelRoute: route }), ...(state.checkout && { checkout: state.checkout }),
      ...(state.model && { model: `antigravity/${state.model}` }) };
  });
  const progress = external.map(row => ({ ...row, recentTools: [], recentOutput: [], toolCount: 0,
    requests: 0, tokens: 0, cost: 0, durationMs: elapsed }));
  const list = external.map(({ id, jobId, recoveryKey, checkout }) =>
    `\`${id}\` (job \`${jobId}\`). Recovery key: \`${recoveryKey}\`.${checkout ? ` Isolated checkout: ${checkout.path} (${checkout.name}).` : ""}`);
  const feedback = list.length === 1 ? `Spawned agent ${list[0]}` : `Spawned ${list.length} background agents using agy.\n- ${list.join("\n- ")}`;
  const hint = lifecycle ? `\nRead proc://<id> for status, write empty content to proc://<id>/kill to cancel. Agent output and transcripts remain at agent://<id> and history://<id>.${irc ? " Write agent://<id> to message a live agent." : ""}` : "";
  return { content: [...native?.content ?? [], { type: "text", text: feedback + hint }], details: {
    projectAgentsDir: null, ...details, totalDurationMs: elapsed,
    results: [...mapped(details?.results), ...external].sort(ordered), progress: [...mapped(details?.progress), ...progress].sort(ordered),
    async: { ...background, state: "running", type: "task", jobId: ids[0], ...(ids.length > 1 ? { jobIds: ids } : {}) },
  } };
}

/** Native-only calls retain the original object. Mixed calls reserve all external jobs behind gates;
 * reject or roll back the reservations before any external prompt if native scheduling fails. */
export function buildTaskTool(host: HostApi, dispatch: Dispatch, definition: { readonly description: string; parameters: unknown }) {
  let lifecycleShown = false;
  return {
    name: "task" as const, label: "Task", approval: "exec", loadMode: "essential" as const, strict: false as const,
    get description() { return definition.description; }, parameters: definition.parameters,
    async execute(callId: string, params: Fields, signal: AbortSignal | undefined, onUpdate: ToolUpdate | undefined, ctx: Context): Promise<ToolResult> {
      const started = Date.now();
      const fail = (message: string, results: Fields[] = []): ToolResult => ({ content: [{ type: "text", text: message }],
        details: { results, projectAgentsDir: null, totalDurationMs: Date.now() - started }, isError: true });
      if (!ctx.invokeTool) return fail("Native omp task is unavailable in this session.");
      let raw = params.tasks;
      if (typeof raw === "string" && raw.trim().startsWith("[")) {
        try { raw = JSON.parse(raw); } catch { return fail("Provide a real JSON array of task items."); }
      }
      const items = Array.isArray(raw) ? raw.map(object) : undefined;
      const candidates = items ?? [params];
      const bindings = new Map<string, DelegationBinding>();
      for (const item of candidates) {
        const agent = text(item.agent)?.trim();
        if (!agent || !/^m\d+$/.test(agent) || bindings.has(agent)) continue;
        if (signal?.aborted) return fail("Task cancelled before dispatch.");
        const binding = await ctx.resolveDelegationMention?.(agent);
        if (binding?.sourceId === "agy") bindings.set(agent, binding);
      }
      if (!bindings.size && ![params, ...candidates].some(item => text(item.agent)?.trim() === "agy")) return ctx.invokeTool(params, { signal, onUpdate });
      if (signal?.aborted) return fail("Task cancelled before dispatch.");
      const jobs: Assignment[] = [];
      const handles: Reservation[] = [];
      const indices: number[] = [];
      let committed = false;
      try {
        const settings = await dispatch.settings(ctx);
        checkSpawn(ctx, settings, dispatch.spawns?.());
        checkBatch(params, items, settings);
        const wave = candidates.filter(item => (item.wake ?? params.wake) === "all");
        for (const [index, item] of candidates.entries()) {
          const agent = text(item.agent)?.trim();
          const binding = agent ? bindings.get(agent) : undefined;
          if (agent !== "agy" && !binding) { indices.push(index); continue; }
          if (wave.length > 1 && wave.includes(item)) throw new Failure("configuration", "wake: all across agents requires native delivery groups unavailable to startAgent");
          const effective = items && item.isolated === undefined ? { ...item, isolated: params.isolated } : item;
          jobs.push(assignment(effective, index, text(params.context)?.trim(), binding, dispatch.config, settings, ctx));
        }
        for (const job of jobs) {
          signal?.throwIfAborted();
          await route(job, host, ctx, callId, signal);
        }
        for (const job of jobs) handles.push(await dispatch.reserve(job, ctx, settings, signal));
        signal?.throwIfAborted();
        const native = indices.length ? await ctx.invokeTool({ ...params, tasks: indices.map(i => candidates[i]) }, { signal, onUpdate }) : undefined;
        if (native?.isError) return native;
        if (signal?.aborted) return fail("Task cancelled before agy dispatch.");
        const result = merge(native, indices, jobs, handles, started, !lifecycleShown && !native, settings.peerMessaging());
        lifecycleShown = true;
        const report = onUpdate ? progressReporter(result, started, onUpdate) : undefined;
        for (const handle of handles) handle.commit(report);
        committed = true;
        onUpdate?.(result);
        return result;
      } catch (error) {
        const reason = signal?.aborted ? "Task cancelled before dispatch." : error instanceof Error ? error.message : String(error);
        const job = jobs[handles.length];
        return fail(reason, job ? [{ index: job.index, agent: "agy", id: job.state.name, status: "failed", exitCode: 1,
          error: reason, stderr: reason, output: "", truncated: false, durationMs: Date.now() - started, tokens: 0, requests: 0 }] : []);
      } finally {
        if (!committed) await Promise.all(handles.map(handle => handle.rollback()));
      }
    },
  };
}
