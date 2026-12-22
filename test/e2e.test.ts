import { expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { watch } from "node:fs";
import { join } from "node:path";
import activate from "../src/index.ts";
import type { Context, HostApi, Incoming, NativeWrite, Ref, Registry, RunTurn, Spec } from "../src/host.ts";
import type { Fields } from "../src/config.ts";
import type { Zod } from "../src/tool-schema.ts";

/** Simulate OMP's host surface while executing the extension entry and a real stdio ACP subprocess. */
class Harness {
  refs = new Map<string, Ref>();
  observed: { from: string; to: string; message: string }[] = [];
  handlers = new Set<(event: { type: string; ref: Ref }) => void>();
  jobs = new Map<string, { spec: Spec; abort: AbortController; rows: Fields[]; result: Promise<string> }>();
  commands = new Map<string, (args: string, ctx: Context) => Promise<void>>();
  shutdown?: () => Promise<void> | void;
  notifications: Fields[] = [];
  errors: string[] = [];
  counter = 0;
  ctx: Context;
  deliveries: string[] = [];
  onActivity?: (description: string) => void;
  contexts: { used: number; size: number }[] = [];
  tools = new Map<string, Parameters<HostApi["registerTool"]>[0]>();

  constructor(cwd: string) {
    this.refs.set("Main", { id: "Main", kind: "main", generation: 0, status: "running", displayName: "Main" });
    this.refs.set("Peer", { id: "Peer", kind: "sub", generation: 0, status: "idle", displayName: "Peer" });
    this.ctx = { cwd, hasUI: false, agent: { id: "Main" }, sessionManager: { getSessionFile: () => null },
      ui: { select: async () => undefined, notify: (message, kind) => {
        if (kind === "error") this.errors.push(message);
        else this.notifications.push(JSON.parse(message));
      } },
      startAgent: async (spec, run) => {
        const generation = ++this.counter;
        const id = `${spec.name || "Agy"}-${generation}`;
        const ref = { id, generation, kind: "sub", parentId: "Main", status: "running", displayName: id, runsElsewhere: true as const };
        this.refs.set(id, ref);
        this.#run(id, spec, run);
        return { id, jobId: id, close: async () => { this.jobs.get(id)?.abort.abort(); ref.status = "parked"; } };
      } };
  }

  #run(id: string, spec: Spec, run: (turn: RunTurn) => Promise<string>): void {
    const abort = new AbortController();
    const rows: Fields[] = [];
    const ref = this.refs.get(id)!;
    ref.status = "running";
    const result = run({ signal: abort.signal, isShutdown: () => false, append: message => { rows.push(...(Array.isArray(message) ? message : [message])); },
      setContextUsage: usage => { this.contexts.push(usage); },
      setActivity: description => { this.deliveries.push(description); this.onActivity?.(description); } });
    void result.then(() => { if (!abort.signal.aborted) ref.status = "idle"; }, () => {});
    this.jobs.set(id, { spec, abort, rows, result });
  }

  follow(id: string, message: Incoming): void {
    const spec = this.jobs.get(id)!.spec;
    this.#run(id, spec, turn => spec.onFollowUp(message, turn));
  }

  kill(id: string): void {
    const ref = this.refs.get(id)!;
    ref.status = "aborted";
    this.jobs.get(id)!.abort.abort();
    for (const handler of this.handlers) handler({ type: "status_changed", ref });
  }

  host(): HostApi {
    const self = this;
    const registry: Registry = {
      get: id => this.refs.get(id), listVisibleTo: id => [...this.refs.values()].filter(ref => ref.id !== id && ["running", "idle"].includes(ref.status)),
      onChange(listener) { self.handlers.add(listener); return () => { self.handlers.delete(listener); }; },
    };
    const schema = { describe() { return this; }, optional() { return this; }, passthrough() { return this; } };
    class Writer implements NativeWrite {
      constructor(private session: Fields) {}
      async execute(_id: string, args: { path: string; content: string }) {
        const from = (this.session.getAgentId as () => string)();
        const to = args.path.slice("agent://".length);
        self.observed.push({ from, to, message: args.content });
        if (to === "all" && self.refs.get(from)?.kind !== "main") return { isError: true, content: [] };
        return { content: [], details: { message: { receipts: [{ to, outcome: "injected" }] } } };
      }
    }
    const zod: Zod = { string: () => schema, enum: () => schema, object: () => schema, array: () => schema,
      boolean: () => schema, unknown: () => schema, null: () => schema, record: () => schema, union: () => schema };
    return { pi: { settings: {}, AgentRegistry: { global: () => registry }, WriteTool: Writer }, zod,
      registerTool(tool) { self.tools.set(tool.name, tool); }, registerCommand(name, { handler }) { self.commands.set(name, handler); },
      on(event, handler) { if (event === "session_shutdown") self.shutdown = handler; } };
  }

  async command(args: string): Promise<string> {
    await this.commands.get("agy-acp")!(args, this.ctx);
    return String(this.notifications.at(-1)?.id);
  }
}

/** Wait for the subprocess's actual log writes, including the idle timer firing in the owner. */
async function records(path: string, predicate: (records: Fields[]) => boolean): Promise<Fields[]> {
  const listener = Promise.withResolvers<Fields[]>();
  const scan = async () => {
    const file = await readFile(path, "utf8").catch(() => "");
    const entries = file.trim().split("\n").filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line) as Fields]; } catch { return []; }
    });
    if (predicate(entries)) listener.resolve(entries);
  };
  const watcher = watch(join(path, ".."), () => void scan().catch(listener.reject));
  const deadline = AbortSignal.timeout(3500);
  deadline.addEventListener("abort", () => listener.reject(new Error("fixture did not reach expected state")), { once: true });
  try { await scan(); return await listener.promise; }
  finally { watcher.close(); }
}

test("plugin rejects unsafe and shared agy app data directories", () => {
  const harness = new Harness(import.meta.dir);
  try {
    for (const appDataDir of [null, 123, "", " ", "..", "../other", "/absolute", "--login", "antigravity-cli", "Antigravity-ACP"]) {
      process.env.OMP_AGY_CONFIG = JSON.stringify({ appDataDir });
      expect(() => activate(harness.host())).toThrow("appDataDir must");
    }
  } finally {
    delete process.env.OMP_AGY_CONFIG;
  }
});

test("task honours scoped policy, serial stages, permission inheritance and a disabled IRC endpoint", async () => {
  const workspace = await mkdtemp(import.meta.dir + "/.case-");
  const log = join(workspace, "wire.jsonl");
  const harness = new Harness(workspace);
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state") });
  try {
    const settings: Fields = { "task.maxRecursionDepth": 2, "task.maxConcurrency": 1, "task.perCallModel": "off",
      "task.enableEffort": true, "task.agentModelOverrides": { agy: "antigravity/gemini-demo" } };
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => false, get: (key: string) => settings[key] }));
    const ctx = { ...harness.ctx, invokeTool: async () => { throw new Error("unexpected native call"); } };
    const tool = harness.tools.get("task")!;
    const steps = { agent: "agy", steps: ["one", "two", "three", "four", "five"], name: "Task with spaces", effort: "hi", solutionSpace: "metadata only" };
    const updates: unknown[] = [];
    const run = (params: Fields) => tool.execute("dispatch", params, undefined, result => updates.push(result), ctx);
    for (const args of [{tasks:[steps]}, {tasks:[steps], context:"shared", model:"x"}, {...steps,model:"gemini-demo"},
        {...steps,task:"conflict"}, {...steps,wake:"never"}, {...steps,steps:[]}, {...steps,tools:["custom"]}]) {
      expect((await run(args)).isError).toBe(true);
    }
    expect(harness.jobs.size).toBe(0);
    const result = await run({context:"shared",tasks:[steps]});
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const job = [...harness.jobs.values()][0]!;
    expect(await job.result).toBe("all done");
    const entries = await records(log, rows => rows.filter(row => row.id === "permission" && row.result).length === 4);
    const prompts = entries.filter(row => row.method === "session/prompt");
    expect(new Set(prompts.map(row => row.pid)).size).toBe(1);
    expect(JSON.stringify(prompts[0])).toContain("shared");
    expect(JSON.stringify(prompts[0])).toContain("Step 2 of 5");
    expect(JSON.stringify(prompts[0])).not.toContain("three");
    expect(JSON.stringify(prompts)).not.toContain("metadata only");
    expect(entries.filter(row => row.method === "session/new")).toHaveLength(1);
    expect(entries.find(row => row.method === "initialize")?.argv).toEqual(["acp", "--app-data-dir", "antigravity-omp-subagent"]);
    expect(entries.filter(row => row.id === "permission").every(row => JSON.stringify(row).includes('"yes"'))).toBe(true);
    expect(job.rows.filter(row => row.role === "toolResult")).toHaveLength(4);
    expect(updates.at(-1)).toMatchObject({ details: { async: { state: "completed" }, progress: [{ status: "completed",
      contextTokens: 120, contextWindow: 500, tokens: 520, toolCount: 4, resolvedModel: "antigravity/gemini-demo" }] } });
    expect(entries.some(row => row.method === "session/set_config_option" && (row.params as Fields).value === "medium")).toBe(true);
  } finally {
    await harness.shutdown?.();
    delete process.env.OMP_AGY_CONFIG;
    delete process.env.MOCK_AGY_LOG;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("structured task corrects JSON in-session, rejects strict violations and labels permissive results", async () => {
  const workspace = await mkdtemp(import.meta.dir + "/.case-");
  const harness = new Harness(workspace);
  const log = join(workspace, "wire.jsonl");
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state") });
  try {
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => false, get: (key: string) => key === "task.structured" ? true : undefined }));
    const tool = harness.tools.get("task")!;
    const ctx = { ...harness.ctx, invokeTool: async () => { throw new Error("unexpected native dispatch"); } };
    for (const [task, schemaMode] of [["SCHEMA_FIX", "strict"], ["SCHEMA_BAD", "strict"], ["SCHEMA_BAD", "permissive"]]) {
      const launch = await tool.execute("schema", { agent: "agy", task, schemaMode,
        outputSchema: { type: "object", required: ["answer"], properties: { answer: { type: "integer" } } } }, undefined, undefined, ctx);
      expect(launch.isError, JSON.stringify(launch.content)).not.toBe(true);
      const job = [...harness.jobs.values()].at(-1)!;
      if (task === "SCHEMA_FIX") expect(JSON.parse(await job.result)).toEqual({ answer: 42 });
      else if (schemaMode === "strict") await expect(job.result).rejects.toThrow("outputSchema validation failed");
      else expect(await job.result).toContain("Warning: outputSchema validation failed");
    }
    const wire = await records(log, rows => rows.filter(row => row.method === "session/prompt").length === 10);
    expect(wire.filter(row => row.method === "session/new")).toHaveLength(3);
  } finally {
    await harness.shutdown?.();
    delete process.env.MOCK_AGY_LOG;
    delete process.env.OMP_AGY_CONFIG;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("disabled messaging strips inherited leases; always requires operator choice and audit failure preserves it", async () => {
  const workspace = await mkdtemp(import.meta.dir + "/.case-");
  const harness = new Harness(workspace);
  const log = join(workspace, "wire.jsonl");
  const stateDir = join(workspace, "state");
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir });
  const before = process.env.OMP_AGY_IRC_AGENT;
  process.env.OMP_AGY_IRC_AGENT = "stale-test-agent";
  try {
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => false }));
    const id = await harness.command("start Review gemini-demo medium CHECK_ENV");
    await harness.jobs.get(id)!.result;
    const audit = join(stateDir, harness.notifications[0].recoveryKey + ".permissions.jsonl");
    await rm(audit);
    await mkdir(audit);
    harness.follow(id, { from: "user", text: "ALWAYS", operator: true });
    await harness.jobs.get(id)!.result;
    harness.ctx.hasUI = true;
    harness.ctx.ui.select = async (_prompt, choices) => choices.find(s => s === "Always allow");
    harness.follow(id, { from: "user", text: "ALWAYS", operator: true });
    await harness.jobs.get(id)!.result;
    const wire = await records(log, rows => rows.filter(row => row.id === "permission").length === 3);
    expect(wire.some(row => row.noLease)).toBe(true);
    expect(wire.filter(row => row.id === "permission").map(row => row.result)).toMatchObject([
      { outcome: { optionId: "no" } }, { outcome: { outcome: "cancelled" } }, { outcome: { optionId: "persist" } },
    ]);
    expect(harness.errors).toEqual(["Permission audit could not be written", "Permission audit could not be written"]);
  } finally {
    await harness.shutdown?.();
    if (before === undefined) delete process.env.OMP_AGY_IRC_AGENT; else process.env.OMP_AGY_IRC_AGENT = before;
    delete process.env.MOCK_AGY_LOG;
    delete process.env.OMP_AGY_CONFIG;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("queued tasks serialize ACP work and resume keeps the original assignment across multiple registrations", async () => {
  const workspace = await mkdtemp(import.meta.dir + "/.case-");
  const harness = new Harness(workspace);
  const log = join(workspace, "wire.jsonl");
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state") });
  try {
    const settings: Fields = { "task.maxConcurrency": 1, "task.maxRecursionDepth": 2, "task.perCallModel": "on",
      "task.agentModelOverrides": { agy: "antigravity/gemini-demo" }, "task.perCallModelAllow": ["antigravity/gemini-demo"] };
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => true, get: (key: string) => settings[key] }));
    const tool = harness.tools.get("task")!;
    const ctx = { ...harness.ctx, invokeTool: async () => { throw new Error("unexpected native dispatch"); } };
    const item = { agent: "agy", name: "First", steps: ["checkpoint", "HOLD"], model: "antigravity/gemini-demo" };
    const run = (args: Fields) => tool.execute("spawn", args, undefined, undefined, ctx);
    settings["task.disabledAgents"] = ["agy"];
    expect((await run(item)).isError).toBe(true);
    settings["task.disabledAgents"] = [];
    expect((await run({ ...item, model: "gemini-default" })).isError).toBe(true);
    const second = { agent: "agy", name: "Second", task: "second job" };
    expect((await run({ context: "shared", tasks: [item, second], wake: "all" })).isError).toBe(true);
    const result = await run({ context: "shared", tasks: [item, second], wake: "each" });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const rows = await records(log, rows => rows.some(row => row.method === "session/prompt" && JSON.stringify(row).includes("HOLD")));
    expect(rows.filter(row => row.method === "session/new")).toHaveLength(1);
    expect(harness.observed).toMatchObject([{ from: "First-1", to: "Main?progress", message: expect.stringContaining("all done") }]);
    const first = harness.jobs.get("First-1")!;
    harness.kill("First-1");
    await expect(first.result).rejects.toThrow("cancelled");
    await harness.jobs.get("Second-2")!.result;
    for (const name of ["First-1", "First-1", "First-1"]) {
      const id = await harness.command(`resume ${name} CHANGE_DIRECTION`);
      const resumed = harness.jobs.get(id)!;
      expect(resumed.spec.task).toBe(first.spec.task);
      expect(await resumed.result).toBe("Changed direction");
      await harness.command(`close ${id}`);
    }
    const wire = await records(log, rows => rows.filter(row => row.method === "session/resume").length === 3);
    const prompts = wire.filter(row => row.method === "session/prompt");
    expect(prompts.filter(row => JSON.stringify(row).includes("checkpoint"))).toHaveLength(1);
    expect(JSON.stringify(prompts[3])).toContain("Step 2 of 2");
  } finally {
    await harness.shutdown?.();
    delete process.env.MOCK_AGY_LOG;
    delete process.env.OMP_AGY_CONFIG;
    await rm(workspace, { recursive: true, force: true });
  }
});

// Mounting a checkout requires a working ovnfs daemon, not just the CLI on PATH.
test.skipIf(process.env.OVNFS_E2E !== "1")("isolated task uses an ovnfs cwd and applies its changes atomically", async () => {
  const workspace = await mkdtemp(import.meta.dir + "/.case-");
  const source = join(workspace, "source");
  await mkdir(source);
  expect(Bun.spawnSync(["git", "init", "-q", workspace]).exitCode).toBe(0);
  await Bun.write(join(source, "isolated.txt"), "initial");
  const harness = new Harness(source);
  const log = join(workspace, "wire.jsonl");
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state") });
  let checkout: { name: string; path: string } | undefined;
  try {
    const settings: Fields = { "task.isolation.enabled": true, "task.isolation.apply": true };
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => false, get: (key: string) => settings[key] }));
    const tool = harness.tools.get("task")!;
    const ctx = { ...harness.ctx, invokeTool: async () => { throw new Error("unexpected native dispatch"); } };
    const launch = await tool.execute("checkout", { agent: "agy", task: "WRITE_CHECKOUT", isolated: true }, undefined, undefined, ctx);
    expect(launch.isError, JSON.stringify(launch.content)).not.toBe(true);
    checkout = (launch.details!.results as { checkout: { name: string; path: string } }[])[0].checkout;
    await [...harness.jobs.values()][0].result;
    const wire = await records(log, rows => rows.some(row => row.checkoutCwd));
    expect(wire.find(row => row.checkoutCwd)?.checkoutCwd).toBe(checkout.path);
    expect(checkout.path).not.toBe(source);
    expect(await readFile(join(checkout.path, "isolated.txt"), "utf8")).toBe("from checkout");
    expect(await readFile(join(source, "isolated.txt"), "utf8")).toBe("from checkout");
  } finally {
    await harness.shutdown?.();
    if (checkout) await Bun.spawn(["ovnfs", "rm", checkout.name], { stdout: "ignore" }).exited;
    delete process.env.MOCK_AGY_LOG;
    delete process.env.OMP_AGY_CONFIG;
    await rm(workspace, { recursive: true, force: true });
  }
}, 10000);

test("verified subagent grants, live spawn hooks and idle eviction apply before ACP work", async () => {
  const workspace = await mkdtemp(import.meta.dir + "/.case-");
  const harness = new Harness(workspace);
  const log = join(workspace, "wire.jsonl");
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state"), appDataDir: "omp-test" });
  const host = harness.host();
  let start: ((event?: unknown, ctx?: Context) => void | Promise<void>) | undefined;
  const hooks: Fields[] = [];
  let block = true, spawns = "native";
  const policy: Fields = { "task.maxIdleAgents": 1, "task.maxRecursionDepth": 2 };
  const ctx: Context = { ...harness.ctx, agent: { id: "Peer", kind: "sub", depth: 1 }, invokeTool: async () => { throw new Error("unexpected native dispatch"); } };
  harness.refs.get("Peer")!.session = { sessionManager: ctx.sessionManager,
    getToolByName: () => ({ session: { sessionManager: ctx.sessionManager, getSessionSpawns: () => spawns } }),
    extensionRunner: { async emitBeforeSubagentSpawn(event) { hooks.push(event); return block ? { block: true, reason: "local policy" } : { model: "antigravity/gemini-demo:medium" }; } },
  };
  try {
    activate({ ...host, on(event, handler) { if (event === "session_start") start = handler; else host.on(event, handler); } },
      async () => ({ scope: {}, peerMessaging: () => false, get: (key: string) => policy[key] }));
    await start?.({}, ctx);
    const tool = harness.tools.get("task")!;
    const run = (name: string) => tool.execute("spawn", { agent: "agy", name, task: "CHECK_ENV" }, undefined, undefined, ctx);
    expect((await run("Denied")).isError).toBe(true);
    expect(hooks).toHaveLength(0);
    spawns = "agy";
    expect((await run("Blocked")).content[0].text).toContain("local policy");
    expect(harness.jobs.size).toBe(0);
    block = false;
    for (const name of ["First", "Second"]) {
      const launch = await run(name);
      expect(launch.isError, JSON.stringify(launch.content)).not.toBe(true);
      const job = [...harness.jobs.values()].at(-1)!;
      expect(job.spec.model).toBe("antigravity/gemini-demo");
      await job.result;
    }
    await records(log, rows => rows.some(row => row.method === "session/close"));
    harness.follow("First-1", { from: "user", operator: true, text: "again" });
    expect(await harness.jobs.get("First-1")!.result).toBe("all done");
    const wire = await records(log, rows => rows.some(row => row.method === "session/resume"));
    expect(wire.filter(row => row.method === "session/new")).toHaveLength(2);
    expect(wire.filter(row => row.method === "initialize").map(row => row.argv)).toEqual(
      Array(3).fill(["acp", "--app-data-dir", "omp-test"]));
    expect(hooks).toHaveLength(3);
  } finally {
    await harness.shutdown?.();
    delete process.env.MOCK_AGY_LOG;
    delete process.env.OMP_AGY_CONFIG;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("OMP command executes native ACP flows and fences cancellation and IRC identities", async () => {
  const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
  const log = join(workspace, "wire.jsonl");
  const harness = new Harness(workspace);
  let peerMessaging = false;
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state"), idleMs: 100,
    cancelMs: 100, permissionMs: 100, headlessAllow: [{ kind: "edit", input: { path: "test-only.txt" } }] });
  try {
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => peerMessaging }));
    peerMessaging = true;
    const id = await harness.command("start Review gemini-demo medium MESSAGE");
    const first = harness.jobs.get(id)!;
    expect(await first.result).toBe("all done");
    expect(first.rows.filter(row => row.role === "toolResult")).toMatchObject([{ toolCallId: "t1", isError: false }]);
    expect(first.rows).toContainEqual(expect.objectContaining({ role: "assistant", usage: expect.objectContaining({ totalTokens: 130 }) }));
    expect(harness.contexts).toEqual([{ used: 120, size: 500 }]);
    expect(first.rows.filter(row => row.role === "assistant")).toHaveLength(2);
    const auditPath = join(workspace, "state", `${harness.notifications[0].recoveryKey}.permissions.jsonl`);
    const decisions = await records(auditPath, rows => rows.length === 1);
    expect(decisions[0]).toMatchObject({ ompId: id, toolCallId: "t1", decision: "approved" });
    expect(decisions[0]).not.toHaveProperty("rawInput");
    expect(harness.observed.filter(message => message.to === "Peer").map(message => message.from)).toEqual([id, id]);
    expect(harness.observed[1].message).toContain("replyTo=abc-123");
    const firstLog = await records(log, rows => rows.some(row => row.method === "session/close"));
    expect(firstLog.filter(row => row.message).map(row => row.status)).toEqual([200, 200, 200, 422, 400, 400]);
    expect(firstLog.filter(row => row.method === "session/set_config_option").map(row => row.params)).toMatchObject([
      { configId: "model-selector-v2", value: "gemini-demo" }, { configId: "effort-for-demo", value: "medium" },
    ]);
    harness.follow(id, { from: "user", operator: true, text: "STALE HOLD" });
    const old = harness.refs.get(id)!;
    harness.refs.set(id, { ...old, generation: old.generation + 1 });
    const stale = await records(log, rows => rows.some(row => row.message === "stale"));
    expect(stale.find(row => row.message === "stale")?.status).toBe(409);
    harness.refs.set(id, old);
    const second = harness.jobs.get(id)!;
    await records(log, rows => rows.some(row => row.method === "session/resume") && rows.filter(row => row.method === "session/prompt").length === 2);
    // Hold a request from the old generation while the original OMP ref is retired.
    harness.kill(id);
    await expect(second.result).rejects.toThrow("cancelled");
    expect(second.rows.filter(row => row.role === "assistant")).toHaveLength(0);
    const third = await harness.command(`resume ${id}`);
    expect(third).not.toBe(id);
    expect(harness.notifications.at(-1)?.previousId).toBe(id);
    expect(await harness.jobs.get(third)!.result).toBe("all done");
    expect(harness.refs.get(id)?.status).toBe("aborted");
    const wire = await records(log, rows => rows.filter(row => row.method === "session/resume").length === 2);
    expect(wire.filter(row => row.method === "session/new")).toHaveLength(1);
    expect(wire.filter(row => row.method === "session/cancel")).toHaveLength(1);
    peerMessaging = false;
    const nativeWrites = harness.observed.length;
    harness.follow(third, { from: "user", operator: true, text: "POLICY_MESSAGE" });
    expect(await harness.jobs.get(third)!.result).toBe("all done");
    const denied = await records(log, rows => rows.filter(row => row.status === 403).length >= 3);
    expect(denied.filter(row => row.status === 403).slice(0, 3).map(row => row.message)).toEqual(["list_peers", "send_message", "reply"]);
    expect(denied.find(row => row.status === 403)?.details).toMatchObject({ error: expect.stringContaining("task.peerMessaging") });
    expect(harness.observed).toHaveLength(nativeWrites);
    await harness.command(`close ${third}`);
  } finally {
    await harness.shutdown?.();
    delete process.env.OMP_AGY_CONFIG;
    delete process.env.MOCK_AGY_LOG;
    await rm(workspace, { recursive: true, force: true });
  }
}, 5000);

test("linked plugin sends IRC through the installed OMP WaitTool", async () => {
  const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
  const project = join(import.meta.dir, "..");
  const log = join(workspace, "wire.jsonl");
  const env = { PATH: process.env.PATH, PI_CONFIG_DIR: join(workspace, "omp"), MOCK_AGY_LOG: log,
    HOME: join(workspace, "home"), OMP_DEV_LAUNCH_DIR: workspace,
    OPENAI_API_KEY: "mock-omp-agent-bootstrap", OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
    OMP_AGY_CONFIG: JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "agy"), cancelMs: 100 }) };
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  try {
    const link = Bun.spawnSync(["omp", "plugin", "link", project], { cwd: workspace, env });
    expect(link.exitCode, link.stderr.toString()).toBe(0);
    proc = Bun.spawn(["omp", "--mode", "rpc", "--no-ui", "--offline", "--model", "openai/gpt-5.2", "-e", join(import.meta.dir, "omp-peer.ts")],
      { cwd: workspace, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    void new Response(proc.stdout).text();
    void new Response(proc.stderr).text();
    proc.stdin.write(`${JSON.stringify({ id: "start", type: "prompt", message: "/agy-acp start Review gemini-demo medium NATIVE_MESSAGE" })}\n`);
    await records(log, rows => rows.some(row => row.method === "session/prompt"));
    proc.stdin.write(`${JSON.stringify({ id: "wait", type: "prompt", message: "/fixture-wait" })}\n`);
    const rows = await records(log, lines => lines.some(row => row.nativeWaitReturned));
    expect(rows.find(row => row.nativePeerDelivery)?.nativePeerDelivery).toMatchObject({ from: "Review", to: "Peer" });
    const final = await records(log, lines => lines.some(row => row.message === "fake"));
    expect(final.filter(row => row.message).map(row => row.status)).toEqual([200, 200, 200, 422, 400, 400]);
    const approval = await records(log, lines => lines.some(row => row.id === "permission"));
    expect(approval.find(row => row.id === "permission")?.result).toMatchObject({ outcome: { outcome: "selected", optionId: "no" } });
  } finally {
    proc?.stdin.end();
    proc?.kill();
    await proc?.exited;
    await rm(workspace, { recursive: true, force: true });
  }
}, 7000);

test("unavailable model or effort stops before the first ACP prompt", async () => {
  const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
  const log = join(workspace, "wire.jsonl");
  const harness = new Harness(workspace);
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state"), cancelMs: 100 });
  try {
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => true }));
    const model = await harness.command("start NoModel nonexistent-model medium Read a file");
    await expect(harness.jobs.get(model)!.result).rejects.toThrow("requested model is not offered");
    const effort = await harness.command("start NoEffort gemini-demo max Read a file");
    await expect(harness.jobs.get(effort)!.result).rejects.toThrow("requested effort is not offered");
    const wire = await records(log, rows => rows.filter(row => row.method === "session/new").length === 2);
    expect(wire.filter(row => row.method === "session/prompt")).toHaveLength(0);
  } finally {
    await harness.shutdown?.();
    delete process.env.OMP_AGY_CONFIG;
    delete process.env.MOCK_AGY_LOG;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("the task tool applies per-call model and effort per item before prompting", async () => {
  const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
  const log = join(workspace, "wire.jsonl");
  const harness = new Harness(workspace);
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state"),
    taskModel: "gemini-demo", taskEffort: "medium" });
  try {
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => true }));
    const tool = harness.tools.get("task")!;
    const ctx = { ...harness.ctx, async invokeTool(): Promise<never> { throw new Error("Unexpected native delegation"); } };
    const items = [
      { agent: "agy", name: "Override", model: "test/model.fast", effort: "balanced-plus", task: "Override prompt" },
      { agent: "agy", name: "Default", task: "Default prompt" },
    ];
    const batch = await tool.execute("batch", { context: "Shared batch", tasks: items }, undefined, undefined, ctx);
    expect(batch.isError, JSON.stringify(batch.content)).not.toBe(true);
    expect(await Promise.all([...harness.jobs.values()].map(job => job.result))).toEqual(["all done", "all done"]);
    const cached = JSON.parse(await readFile(join(workspace, "state/catalog.json"), "utf8"));
    expect(cached.models).toContainEqual(expect.objectContaining({ id: "gemini-demo", efforts: ["low", "medium"] }));
    expect(cached.models).toContainEqual(expect.objectContaining({ id: "test/model.fast", efforts: ["low"] }));
    const entries = await records(log, rows => rows.filter(row => row.method === "session/prompt").length === 2);
    for (const [task, model, configId, effort] of [
      ["Override prompt", "test/model.fast", "effort-for-default", "balanced-plus"],
      ["Default prompt", "gemini-demo", "effort-for-demo", "medium"],
    ]) {
      const prompt = entries.find(row => row.method === "session/prompt" && JSON.stringify(row.params).includes(task));
      expect(prompt).toBeDefined();
      expect(entries.filter(row => row.pid === prompt!.pid && row.method === "session/set_config_option").map(row => row.params)).toMatchObject([
        { configId: "model-selector-v2", value: model }, { configId, value: effort },
      ]);
    }
    await harness.command("close Override-1");
    const resumed = await harness.command("resume Override-1");
    expect(await harness.jobs.get(resumed)!.result).toBe("all done");
    const resumedWire = await records(log, rows => rows.some(row => row.method === "session/resume") && rows.filter(row => row.method === "session/prompt").length === 3);
    const resumedPid = resumedWire.find(row => row.method === "session/resume")!.pid;
    expect(resumedWire.filter(row => row.pid === resumedPid && row.method === "session/set_config_option").map(row => row.params)).toMatchObject([
      { configId: "model-selector-v2", value: "test/model.fast" }, { configId: "effort-for-default", value: "balanced-plus" },
    ]);
    for (const [name, selection, expected] of [
      ["BadModel", { model: "missing/model" }, "requested model is not offered"],
      ["BadEffort", { effort: "unadvertised-level" }, "requested effort is not offered"],
    ] as const) {
      const dispatch = await tool.execute(name, { agent: "agy", name, task: `Run ${name}`, ...selection }, undefined, undefined, ctx);
      expect(dispatch.isError, JSON.stringify(dispatch.content)).not.toBe(true);
      await expect([...harness.jobs.values()].at(-1)!.result).rejects.toThrow(expected);
    }
    const final = await records(log, rows => rows.filter(row => row.method === "session/new").length === 4);
    expect(final.filter(row => row.method === "session/prompt")).toHaveLength(3);
  } finally {
    await harness.shutdown?.();
    delete process.env.OMP_AGY_CONFIG;
    delete process.env.MOCK_AGY_LOG;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("an agy task selects the base model and effort from a combined ID", async () => {
  const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
  const log = join(workspace, "wire.jsonl");
  const harness = new Harness(workspace);
  process.env.MOCK_AGY_LOG = log;
  process.env.MOCK_AGY_AUTH = "both";
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state") });
  try {
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => true }));
    const tool = harness.tools.get("task")!;
    const ctx = { ...harness.ctx, async invokeTool(): Promise<never> { throw new Error("Unexpected native delegation"); } };
    const request = { agent: "agy", model: "gemini-4-neon-high", task: "Read the docs" };
    const dispatch = await tool.execute("combined", request, undefined, undefined, ctx);
    expect(dispatch.isError, JSON.stringify(dispatch.content)).not.toBe(true);
    expect(await harness.jobs.get("Agy-1")!.result).toBe("all done");
    const wire = await records(log, rows => rows.some(row => row.method === "session/prompt"));
    expect(wire.filter(row => row.method === "session/set_config_option").map(row => row.params)).toMatchObject([
      { configId: "model", value: "gemini-4-neon" }, { configId: "thought_level", value: "high" },
    ]);
    const agreed = await tool.execute("agreed", { ...request, effort: "high" }, undefined, undefined, ctx);
    expect(agreed.isError, JSON.stringify(agreed.content)).not.toBe(true);
    expect(await harness.jobs.get("Agy-2")!.result).toBe("all done");
  } finally {
    await harness.shutdown?.();
    delete process.env.OMP_AGY_CONFIG;
    delete process.env.MOCK_AGY_LOG;
    delete process.env.MOCK_AGY_AUTH;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("agy task errors explain native-only fields and conflicting effort before registration", async () => {
  const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
  const log = join(workspace, "wire.jsonl");
  const harness = new Harness(workspace);
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state") });
  try {
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => true }));
    const tool = harness.tools.get("task")!;
    const ctx = { ...harness.ctx, async invokeTool(): Promise<never> { throw new Error("Unexpected native delegation"); } };
    const task = { agent: "agy", task: "Read the docs" };
    const unsupported = await tool.execute("unsupported", { ...task, steps: ["Read the docs"], tools: ["read"], isolated: true }, undefined, undefined, ctx);
    expect(unsupported.isError).toBe(true);
    const message = String(unsupported.content[0]?.text);
    expect(message).toContain("cannot execute OMP eval-defined tools");
    const conflict = await tool.execute("conflict", { ...task, model: "gemini-4-neon-high", effort: "medium" }, undefined, undefined, ctx);
    expect(conflict.isError).toBe(true);
    expect(String(conflict.content[0]?.text)).toContain('effort "medium" conflicts with the "high" suffix in model "gemini-4-neon-high"');
    expect(harness.jobs.size).toBe(0);
    expect(await Bun.file(log).exists()).toBe(false);
  } finally {
    await harness.shutdown?.();
    delete process.env.OMP_AGY_CONFIG;
    delete process.env.MOCK_AGY_LOG;
    await rm(workspace, { recursive: true, force: true });
  }
});

for (const [task, expected, error] of [
  ["STEER_ME", "Changed direction", undefined],
  ["STEER_TIMEOUT", "Partial progress original completed", "did not settle"],
  ["STEER_REJECT", "all done", "rejected the continuation"],
] as const) {
  test(`running task handles mid-turn steer for ${task}`, async () => {
    const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
    const log = join(workspace, "wire.jsonl");
    const harness = new Harness(workspace);
    process.env.MOCK_AGY_LOG = log;
    process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state"),
      taskModel: "gemini-demo", taskEffort: "medium", cancelMs: 50, turnTimeoutMs: 2000 });
    try {
      activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => true }));
      const tool = harness.tools.get("task")!;
      const ctx = { ...harness.ctx, async invokeTool(): Promise<never> { throw new Error("Unexpected native delegation"); } };
      const dispatch = await tool.execute("start", { agent: "agy", task }, undefined, undefined, ctx);
      expect(dispatch.details).toMatchObject({ async: { jobId: "Agy-1", state: "running" } });
      const id = "Agy-1";
      const job = harness.jobs.get(id)!;
      await records(log, rows => rows.some(row => row.heldForSteering === task));
      const steer: Incoming = { from: "user", operator: true, text: "CHANGE_DIRECTION" };
      await Promise.all([job.spec.onMessage(steer), job.spec.onMessage({ ...steer })]);
      expect(await job.result).toBe(expected);
      expect(job.abort.signal.aborted).toBe(false);
      expect(harness.refs.get(id)?.status).toBe("idle");
      expect(job.rows.filter(row => row.role === "user" && row.content === "CHANGE_DIRECTION")).toHaveLength(1);
      const wire = await records(log, rows => rows.some(row => row.method === "session/cancel"));
      expect(wire.filter(row => row.method === "session/cancel")).toHaveLength(1);
      if (task !== "STEER_TIMEOUT") {
        const replacement = wire.filter(row => row.method === "session/prompt")[1]!;
        const params = replacement.params;
        if (typeof params !== "object" || params === null || !("prompt" in params) || !Array.isArray(params.prompt)) {
          throw new Error("Replacement had no prompt");
        }
        const payload: string = params.prompt[0].text;
        expect(wire.indexOf(replacement)).toBeGreaterThan(wire.findIndex(row => row.cancelledSteeringPrompt));
        expect(payload).toBe("CHANGE_DIRECTION");
        expect(payload.match(/CHANGE_DIRECTION/g)).toHaveLength(1);
      }
      if (error) {
        expect(harness.errors).toEqual([expect.stringContaining(error)]);
        harness.follow(id, { from: "user", operator: true, text: "Continue" });
        expect(await harness.jobs.get(id)!.result).toBe("Changed direction");
      }
    } finally {
      await harness.shutdown?.();
      delete process.env.OMP_AGY_CONFIG;
      delete process.env.MOCK_AGY_LOG;
      await rm(workspace, { recursive: true, force: true });
    }
  });
}

for (const task of ["STEER_AFTER_TOOLS", "STEER_TOOL_END_TURN", "STOP_DURING_TOOL"]) {
  test(`mid-turn input protects active tools for ${task}`, async () => {
    const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
    const log = join(workspace, "wire.jsonl");
    const harness = new Harness(workspace);
    const observed = Promise.withResolvers<void>();
    harness.onActivity = description => { if (description === "Last tool · pending") observed.resolve(); };
    process.env.MOCK_AGY_LOG = log;
    process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state"),
      taskModel: "gemini-demo", taskEffort: "medium", cancelMs: 100, turnTimeoutMs: 2000 });
    try {
      activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => true }));
      const tool = harness.tools.get("task")!;
      const ctx = { ...harness.ctx, async invokeTool(): Promise<never> { throw new Error("Unexpected native delegation"); } };
      await tool.execute("start", { agent: "agy", task }, undefined, undefined, ctx);
      const id = "Agy-1";
      const job = harness.jobs.get(id)!;
      await Promise.race([observed.promise, job.result]);
      const steer: Incoming = { from: "user", operator: true, text: "CHANGE_DIRECTION" };
      await Promise.all([job.spec.onMessage(steer), job.spec.onMessage({ ...steer })]);
      expect(job.rows.filter(row => row.role === "user" && row.content === steer.text)).toHaveLength(1);

      if (task === "STOP_DURING_TOOL") {
        harness.kill(id);
        await expect(job.result).rejects.toThrow("cancelled");
        const wire = await records(log, rows => rows.some(row => row.cancelledActiveSteeringTools));
        expect(wire.find(row => row.cancelledActiveSteeringTools)?.cancelledActiveSteeringTools).toEqual(["first", "last"]);
        expect(wire.filter(row => row.method === "session/prompt")).toHaveLength(1);
        return;
      }

      await appendFile(log, '{"finishFirstTool":true}\n');
      const first = await records(log, rows => rows.some(row => row.settledSteeringTool === "first" || row.cancelledActiveSteeringTools));
      expect(first.some(row => row.method === "session/cancel")).toBe(false);
      await appendFile(log, '{"finishLastTool":true}\n');
      expect(await job.result).toBe("Changed direction");
      expect(job.abort.signal.aborted).toBe(false);
      const wire = await records(log, rows => rows.some(row => row.settledSteeringTool === "last"));
      const cancel = wire.findIndex(row => row.method === "session/cancel");
      expect(wire.some(row => row.cancelledActiveSteeringTools)).toBe(false);
      if (task === "STEER_AFTER_TOOLS") {
        expect(cancel).toBeGreaterThan(wire.findIndex(row => row.settledSteeringTool === "last"));
        const prompts = wire.filter(row => row.method === "session/prompt");
        expect(prompts).toHaveLength(2);
        expect(wire.indexOf(prompts[1]!)).toBeGreaterThan(cancel);
        expect(JSON.stringify(prompts[1]?.params).match(/CHANGE_DIRECTION/g)).toHaveLength(1);
      } else {
        expect(cancel).toBe(-1);
        expect(wire.filter(row => row.method === "session/prompt")).toHaveLength(2);
        expect(job.rows.filter(row => row.role === "user" && row.content === steer.text)).toHaveLength(1);
      }
    } finally {
      await harness.shutdown?.();
      delete process.env.OMP_AGY_CONFIG;
      delete process.env.MOCK_AGY_LOG;
      await rm(workspace, { recursive: true, force: true });
    }
  });
}

const authCases = [
  { label: "prefers personal OAuth", mode: "both", selected: "oauth-personal" },
  { label: "uses advertised business OAuth", mode: "business-only", selected: "oauth-business" },
  { label: "honors an explicit method", mode: "both", method: "oauth-business", selected: "oauth-business" },
  { label: "fails when only billed methods are offered", mode: "no-oauth", error: "did not advertise an OAuth" },
  { label: "rejects an unadvertised explicit method", mode: "business-only", method: "oauth-personal", error: "did not advertise configured authMethod" },
  { label: "directs interactive login to agy", mode: "interactive", selected: "oauth-personal", error: "agy acp --login" },
  { label: "bounds authentication wait time", mode: "timeout", selected: "oauth-personal", error: "agy acp --login" },
];

for (const scenario of authCases) {
  test(`ACP ${scenario.label}`, async () => {
    const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
    const log = join(workspace, "wire.jsonl");
    const harness = new Harness(workspace);
    process.env.MOCK_AGY_LOG = log;
    process.env.MOCK_AGY_AUTH = scenario.mode;
    process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state"),
      rpcTimeoutMs: 200, cancelMs: 100, authMethod: scenario.method });
    try {
      activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => true }));
      const id = await harness.command("start Review gemini-4-neon xhigh Read a file");
      if (scenario.error) await expect(harness.jobs.get(id)!.result).rejects.toThrow(scenario.error);
      else expect(await harness.jobs.get(id)!.result).toBe("all done");
      const wire = await records(log, rows => rows.some(row => row.method === "initialize"));
      const requestOrder = wire.filter(row => typeof row.method === "string").map(row => row.method);
      const auth = wire.filter(row => row.method === "authenticate");
      expect(auth.map(row => row.params)).toEqual(scenario.selected ? [{ methodId: scenario.selected }] : []);
      if (scenario.error) expect(requestOrder).not.toContain("session/prompt");
      else {
        expect(requestOrder).toEqual(["initialize", "session/new", "authenticate", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"]);
        expect(wire.filter(row => row.method === "session/set_config_option").map(row => row.params)).toMatchObject([
          { configId: "model", value: "gemini-4-neon" }, { configId: "thought_level", value: "xhigh" },
        ]);
      }
    } finally {
      await harness.shutdown?.();
      delete process.env.OMP_AGY_CONFIG;
      delete process.env.MOCK_AGY_AUTH;
      delete process.env.MOCK_AGY_LOG;
      await rm(workspace, { recursive: true, force: true });
    }
  });
}

test("the task tool forwards native calls and returns agy registrations before completion", async () => {
  const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
  const log = join(workspace, "wire.jsonl");
  const harness = new Harness(workspace);
  const calls: Fields[] = [];
  const nativeResult = { content: [{ type: "text", text: "native result" }], details: { async: { jobId: "Native" }, results: [] } };
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "state"),
    taskModel: "gemini-demo", taskEffort: "medium" });
  try {
    activate(harness.host(), async () => ({ scope: {}, peerMessaging: () => true }));
    const tool = harness.tools.get("task");
    expect(tool).toBeDefined();
    const ctx = { ...harness.ctx, async invokeTool(params: Fields) { calls.push(params); return nativeResult; } };
    const native = { agent: "custom-reviewer", steps: ["Inspect"], solutionSpace: "open", isolated: true };
    expect(await tool!.execute("native", native, undefined, undefined, ctx)).toBe(nativeResult);
    expect(calls[0]).toBe(native);
    const external = { name: "Research", agent: "agy", task: "Read the docs", solutionSpace: "Known inputs" };
    const second = { name: "Compare", agent: "agy", task: "Compare the alternatives", solutionSpace: "Open" };
    const mixed = await tool!.execute("mixed", { context: "Shared batch context", tasks: [external, native, second] }, undefined, undefined, ctx);
    expect(mixed.isError).not.toBe(true);
    expect(mixed.details).toMatchObject({
      async: { state: "running", type: "task", jobId: "Research-1", jobIds: ["Research-1", "Native", "Compare-2"] },
      results: [
        { agent: "agy", id: "Research-1", jobId: "Research-1", status: "pending", recoveryKey: expect.any(String) },
        { agent: "agy", id: "Compare-2", jobId: "Compare-2", status: "pending", recoveryKey: expect.any(String) },
      ],
    });
    expect(calls[1]).toEqual({ context: "Shared batch context", tasks: [native] });
    expect([...harness.jobs.values()].map(job => [job.spec.name, job.spec.task])).toEqual([
      ["Research", expect.stringContaining("Shared batch context")], ["Compare", expect.stringContaining("Compare the alternatives")],
    ]);
    const flat = await tool!.execute("flat", { agent: "agy", task: "Read the docs" }, undefined, undefined, ctx);
    expect(flat.content[0]?.text).toContain("Spawned agent `Agy-3` (job `Agy-3`)");
    expect([...harness.jobs.values()].at(-1)?.spec).toMatchObject({ name: "", task: expect.stringContaining("Complete assignment thoroughly:\n\nRead the docs") });
    const failure = await tool!.execute("failure", { ...external, task: "" }, undefined, undefined, ctx);
    expect(failure.isError).toBe(true);
    expect(harness.jobs.size).toBe(3);
    const onlyAgy = await tool!.execute("batch", { context: "Shared batch", tasks: [{ agent: "agy", task: "Read the docs" }] }, undefined, undefined, ctx);
    expect(onlyAgy.details).toMatchObject({ async: { state: "running", jobId: "Agy-4", type: "task" },
      results: [{ agent: "agy", id: "Agy-4", status: "pending" }] });
    expect(await Promise.all([...harness.jobs.values()].map(job => job.result))).toEqual(Array(4).fill("all done"));
    expect(calls).toHaveLength(2);
    const abort = new AbortController();
    const held = await tool!.execute("cancel", { ...external, name: "Hold", task: "HOLD" }, abort.signal, undefined, ctx);
    expect(held.details).toMatchObject({ async: { jobId: "Hold-5" }, results: [{ id: "Hold-5", status: "pending" }] });
    await records(log, rows => rows.some(row => row.method === "session/prompt" && JSON.stringify(row.params).includes("HOLD")));
    abort.abort();
    const job = harness.jobs.get("Hold-5")!;
    expect(harness.refs.get("Hold-5")?.status).toBe("running");
    expect(job.abort.signal.aborted).toBe(false);
    harness.kill("Hold-5");
    await expect(job.result).rejects.toThrow("cancelled");
    await records(log, rows => rows.some(row => row.method === "session/cancel"));
  } finally {
    await harness.shutdown?.();
    delete process.env.OMP_AGY_CONFIG;
    delete process.env.MOCK_AGY_LOG;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("delegation targets reject invalid or ambiguous configuration before startup", () => {
  const valid = { id: "demo", aliases: ["short"], efforts: ["low"], defaultEffort: "low" };
  try {
    for (const delegationTargets of [[valid, valid], [valid, {id:"other", aliases:["short"]}], [{...valid,defaultEffort:"high"}], [{id:"wrong:id"}], [null]]) {
      process.env.OMP_AGY_CONFIG = JSON.stringify({delegationTargets});
      expect(() => activate(new Harness(import.meta.dir).host())).toThrow("delegationTargets");
    }
  } finally { delete process.env.OMP_AGY_CONFIG; }
});

test("delegation target catalog, authorization and dispatch survive mixed batches and restarts", async () => {
  const workspace = await mkdtemp(import.meta.dir + "/.case-");
  const stateDir = join(workspace, "state");
  const log = join(workspace, "wire.jsonl");
  const harness = new Harness(workspace);
  const host = harness.host();
  const native: Fields[] = [];
  const item = {agent:"m1",task:"private assignment",solutionSpace:"scope"};
  const binding = { sourceId:"agy", model:"gemini-demo", effort:"medium" };
  const ctx: Context = { ...harness.ctx, async resolveDelegationMention(name) {
    if (name === "m1") return binding;
    if (name === "m2") return {...binding, sourceId:"another"};
    if (name === "m3") return {sourceId:"agy",model:"gemini-demo"};
  }, async invokeTool(params) { native.push(params); return {content:[{type:"text",text:"native"}],details:{async:{jobId:"native"}}}; } };
  let source!: Parameters<NonNullable<HostApi["registerDelegationMentionSource"]>>[0];
  const config = {executable:join(import.meta.dir,"mock-acp.ts"),stateDir,taskEffort:"low"};
  process.env.MOCK_AGY_LOG = log;
  process.env.OMP_AGY_CONFIG = JSON.stringify({...config,delegationTargets:[{id:"gemini-demo",name:"Demo",aliases:["demo"],efforts:["medium"],defaultEffort:"medium"}]});
  try {
    const key = crypto.randomUUID();
    await Bun.write(join(stateDir,key+".json"), JSON.stringify({key,model:"gemini-4-neon",effort:"high",sessionId:"old",task:"old secret"}));
    await Bun.write(join(stateDir,crypto.randomUUID()+".json"), JSON.stringify({model:"unconfirmed",effort:"high",sessionId:"bad",configured:false}));
    const register: NonNullable<HostApi["registerDelegationMentionSource"]> = value => { source = value; };
    activate({...host,registerDelegationMentionSource:register},async()=>({scope:{},peerMessaging:()=>true}));
    expect(source.id).toBe("agy");
    expect(source.list()).toContainEqual(expect.objectContaining({id:"gemini-4-neon",aliases:expect.arrayContaining(["neon"]),efforts:["high"]}));
    expect(source.list().some(target => target.id === "unconfirmed")).toBe(false);
    expect(source.list()).toContainEqual(expect.objectContaining({id:"gemini-demo",aliases:expect.arrayContaining(["demo"])}));
    expect(await Bun.file(log).exists()).toBe(false);
    const tool = harness.tools.get("task")!;
    const run = (args:Fields, context=ctx, signal?:AbortSignal)=>tool.execute("dispatch",args,signal,undefined,context);
    for(const bad of [{model:"different"},{effort:"low"},{model:"gemini-demo-high"},{speed:"fast"},{task:""},{steps:["one"]},{tools:["custom"]},{isolated:true}]) {
      expect((await run({context:"shared", tasks:[{agent:"worker",task:"worker job"},{...item,...bad}]})).isError).toBe(true);
    }
    expect((await run(item,{...ctx,agent:{id:"Sub",kind:"sub"}})).isError).toBe(true);
    expect((await run(item,{...ctx,sessionModes:{getState:()=>({plan:{status:"active"}})}})).isError).toBe(true);
    const abort = new AbortController();
    expect((await run(item,{...ctx,resolveDelegationMention: async()=>{abort.abort();return binding;}},abort.signal)).isError).toBe(true);
    expect((await run({context:"shared",tasks:[{...item,name:"same"},{agent:"worker",name:"Same"}]})).isError).toBe(true);
    expect(native).toHaveLength(0);
    expect(harness.jobs.size).toBe(0);
    const other = {...item,agent:"m2"};
    await run(other);
    await run(item,{...ctx,resolveDelegationMention:undefined});
    expect(native[0]).toBe(other);
    expect(native[1]).toBe(item);
    const result = await run({tasks:[item,other,{...item,agent:"agy",model:"gemini-demo",name:"Explicit",effort:"medium"}],context:"background"});
    expect(result.details?.async).toMatchObject({jobIds:["Agy-1","native","Explicit-2"]});
    expect(native[2].tasks).toEqual([other]);
    expect(harness.jobs.get("Agy-1")?.spec).toMatchObject({agent:"agy",model:"antigravity/gemini-demo",task:expect.stringContaining("background")});
    expect((await run({...item,agent:"m3",name:"Default"})).isError).not.toBe(true);
    expect(await Promise.all([...harness.jobs.values()].map(job=>job.result))).toEqual(Array(3).fill("all done"));
    const entries = await records(log,rows=>rows.filter(row=>row.method==="session/prompt").length===3);
    expect(entries.filter(row=>row.method==="session/set_config_option" && (row.params as Fields).value==="medium")).toHaveLength(3);
    const abortAfterNative = new AbortController();
    const cancelled = await run({context:"shared",tasks:[other,item]}, {...ctx, async invokeTool() {
      abortAfterNative.abort();
      return {content:[]};
    }}, abortAfterNative.signal);
    expect(cancelled.content[0].text).toContain("cancelled before agy dispatch");
    expect(harness.refs.get("Agy-4")?.status).toBe("parked");
    const failed = await run({context:"shared",tasks:[other,item]},{...ctx,startAgent:async()=>{throw new Error("denied");}});
    expect(failed).toMatchObject({isError:true,details:{results:[{status:"failed",agent:"agy"}]}});
    expect(failed.content[0].text).toBe("denied");
    expect(native).toHaveLength(3);
    const catalog = join(stateDir,"catalog.json");
    expect((await stat(catalog)).mode & 0o777).toBe(0o600);
    const snapshot = await readFile(catalog,"utf8");
    expect(snapshot).not.toMatch(/private assignment|old secret|sessionId|credentials/);
    process.env.OMP_AGY_CONFIG = JSON.stringify(config);
    activate({...new Harness(workspace).host(),registerDelegationMentionSource:register});
    expect(source.list()).toContainEqual(expect.objectContaining({id:"gemini-demo",efforts:["low","medium"]}));
    expect(source.list()).toContainEqual(expect.objectContaining({id:"test/model.fast"}));
    await Bun.write(catalog, "bad-json");
    const restarted = new Harness(workspace).host();
    restarted.pi.registerDelegationMentionSource = register;
    activate(restarted);
    expect(source.list()).toContainEqual(expect.objectContaining({id:"gemini-4-neon", aliases:expect.arrayContaining(["neon"])}));
  } finally {
    await harness.shutdown?.();
    delete process.env.MOCK_AGY_LOG;
    delete process.env.OMP_AGY_CONFIG;
    await rm(workspace,{recursive:true,force:true});
  }
});

test("legacy combined model IDs normalize to their base delegation target", async () => {
  const workspace = await mkdtemp(import.meta.dir + "/.case-");
  const stateDir = join(workspace, "state");
  let source!: Parameters<NonNullable<HostApi["registerDelegationMentionSource"]>>[0];
  const register: NonNullable<HostApi["registerDelegationMentionSource"]> = value => { source = value; };
  try {
    await Bun.write(join(stateDir, crypto.randomUUID() + ".json"), JSON.stringify({ model: "gemini-4-hydrogen-high", effort: "high", sessionId: "legacy" }));
    await Bun.write(join(stateDir, "catalog.json"), JSON.stringify({ version: 1, models: [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium"] },
      { id: "gemini-4-neon-high", efforts: ["high"] },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ] }));
    process.env.OMP_AGY_CONFIG = JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir });
    activate({ ...new Harness(workspace).host(), registerDelegationMentionSource: register });
    const targets = source.list();
    expect(targets.some(target => target.id.endsWith("-high"))).toBe(false);
    expect(targets.some(target => target.aliases?.includes("high"))).toBe(false);
    expect(targets).toContainEqual(expect.objectContaining({ id: "gemini-4-hydrogen", aliases: expect.arrayContaining(["hydrogen"]), efforts: ["high"] }));
    expect(targets).toContainEqual(expect.objectContaining({ id: "gemini-4-neon", name: "Gemini 4 Neon · Antigravity", efforts: ["low", "medium", "high"] }));
    expect(targets.find(target => target.id === "gemini-4-neon")?.aliases).toEqual([]);
    expect(targets.find(target => target.id === "gemini-pro-orchestrator-neon")?.aliases).toEqual([]);
  } finally {
    delete process.env.OMP_AGY_CONFIG;
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a host with a registry keeps missing or non-builtin task definitions untouched", async () => {
  for (const tools of [[], [{ name: "task", sourceInfo: { source: "extension" } }], [{ name: "task" }]]) {
    const harness = new Harness(import.meta.dir);
    const host = harness.host();
    let start!: () => void | Promise<void>;
    activate({ ...host, getAllTools: () => tools, on(event, handler) {
      if (event === "session_start") start = handler;
      else host.on(event, handler);
    } });
    await start();
    expect(harness.tools.has("task")).toBe(false);
  }
});

const variants = [{batch:true,steps:false,mention:false},{batch:true,steps:true,mention:false},{batch:false,steps:true,mention:false}];
if (process.env.OMP_DELEGATION_E2E) variants.push({batch:true,steps:false,mention:true});
for (const {batch, steps, mention} of variants) {
test(`installed OMP exposes agy on its model-facing task tool (batch=${batch}, steps/effort=${steps}, mention=${mention})`, async () => {
  const workspace = await mkdtemp(`${import.meta.dir}/.case-`);
  const log = join(workspace, "wire.jsonl");
  const project = join(import.meta.dir, "..");
  const env = { PATH: process.env.PATH, PI_CONFIG_DIR: join(workspace, "omp"), MOCK_AGY_LOG: log,
    HOME: join(workspace, "home"), OMP_DEV_LAUNCH_DIR: workspace,
    FIXTURE_BATCH: String(batch), FIXTURE_STEPS: String(steps),
    OMP_AGY_CONFIG: JSON.stringify({ executable: join(import.meta.dir, "mock-acp.ts"), stateDir: join(workspace, "agy"),
      taskModel: mention ? "unexpected" : "gemini-demo", taskEffort: mention ? "low" : "medium", cancelMs: 100,
      ...(mention && {delegationTargets:[{id:"gemini-demo",aliases:["neon"],efforts:["medium"]}]}) }) };
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  let stderr: Promise<string> | undefined;
  try {
    if (steps) await Bun.write(join(workspace, ".omp/config.yml"), `task:\n  batch: ${batch}\n  steps: true\n  enableEffort: true\n`);
    const linked = Bun.spawnSync(["omp", "plugin", "link", project], { cwd: workspace, env });
    expect(linked.exitCode, linked.stderr.toString()).toBe(0);
    proc = Bun.spawn(["omp", "--mode", "rpc", "--no-ui", "--offline", "--model", "fixture/task-drive", "-e", join(import.meta.dir, "omp-task-provider.ts")],
      { cwd: workspace, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    void new Response(proc.stdout).text();
    stderr = new Response(proc.stderr).text();
    proc.stdin.write(`${JSON.stringify({ id: "start", type: "prompt", message: mention ? "让 ^neon:medium 回复 ok" : "让 agy 回复 ok" })}\n`);
    const rows = await records(log, entries => entries.some(row => row.hostedToolResult));
    const selected = rows.find(row => row.toolCall);
    const item = { agent: mention ? "m1" : "agy", name: "Agy", solutionSpace: "", ...(steps ? { steps: ["回复 ok"], effort: "hi" } : { task: "回复 ok" }) };
    expect(selected?.toolCall).toEqual({ name: "task", args: batch ? { context: "Fixture context", tasks: [item] } : item });
    expect(selected?.toolNames).not.toContain("agy_acp");
    expect(selected?.taskDescription).toContain("# Inputs");
    expect(selected?.taskDescription).toContain("# Available Agents");
    expect(selected?.taskDescription).toContain("# Antigravity (agy)");
    if (steps) expect(selected?.taskDescription).toContain('"lo"');
    const schema = selected?.taskSchema as { required: string[]; properties: { tasks: { items: { required: string[]; properties: Fields } } } };
    if (batch) expect(schema.required.toSorted()).toEqual(["context", "tasks"]);
    const assignment = batch ? schema.properties.tasks.items : schema;
    expect(assignment.required.toSorted()).toEqual(steps ? ["solutionSpace"] : ["solutionSpace", "task"]);
    expect(assignment.properties).toMatchObject({
      agent: { description: expect.stringContaining("agy") }, task: { type: "string" },
      model: { description: expect.stringContaining("gemini-4-neon-high") },
      effort: { type: "string", description: expect.stringContaining("match the suffix") },
      ...(steps && { steps: { type: "array" } }),
    });
    const completion = await records(log, entries => entries.some(row => row.backgroundResult));
    expect(completion.filter(row => row.spawnHook).map(row => row.spawnHook)).toMatchObject([{ agent: "agy", itemIndex: 0, invocationKind: "task" }]);
    expect(completion.find(row => row.hostedToolResult)?.hostedToolResult).toMatchObject({ toolName: "task", isError: false,
      content: [{ type: "text", text: expect.stringContaining("Spawned agent `Agy` (job `Agy`)") }],
      details: { async: { state: "running", jobId: "Agy", type: "task" },
        results: [{ id: "Agy", jobId: "Agy", agent: "agy", status: "pending", recoveryKey: expect.any(String) }] } });
    expect(completion.find(row => row.method === "session/prompt")?.params, JSON.stringify(completion.filter(row => row.backgroundResult || row.invalidSession))).toMatchObject({ prompt: [{ text: expect.stringContaining("Complete assignment thoroughly:\n\n回复 ok") }] });
    if (steps) expect(completion.some(row => row.method === "session/set_config_option" &&
      (row.params as Fields).value === "medium")).toBe(true);
    expect(JSON.stringify(completion.find(row => row.backgroundResult)?.backgroundResult)).toContain("has completed.\\nResume your work using the result below.\\nok");
    if (mention) expect(completion.some(row => row.method === "session/set_config_option" && (row.params as Fields).value === "medium")).toBe(true);
    const cases = [["", 'Unknown agent "unknown-fixture-agent"']];
    if (steps) cases.push(["missing work", batch ? "missing `steps`" : "Missing `steps`"], ["bad effort", 'Use "lo", "med", or "hi"']);
    for (const [index, [input, error]] of cases.entries()) {
      proc.stdin.write(`${JSON.stringify({ id: `native-${index}`, type: "prompt", message: `Run native validation ${input}` })}\n`);
      const native = await records(log, entries => entries.filter(row => row.requestedAgent === "unknown-fixture-agent").length > index);
      expect(native.filter(row => row.requestedAgent === "unknown-fixture-agent")[index].hostedToolResult).toMatchObject({ toolName: "task", isError: true,
        content: [{ type: "text", text: expect.stringContaining(error) }] });
    }
  } catch (error) {
    proc?.kill();
    const diagnostics = await stderr;
    if (diagnostics?.trim()) throw new Error(diagnostics, { cause: error });
    throw error;
  } finally {
    proc?.stdin.end();
    proc?.kill();
    await proc?.exited;
    await rm(workspace, { recursive: true, force: true });
  }
}, 7000);
}
